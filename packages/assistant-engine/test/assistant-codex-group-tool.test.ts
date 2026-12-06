import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  addCaptureWithLookup,
  CAPTURE_LOOKUP_INDEX_PATH,
  findCaptureByLookup,
  initializeVault,
  runGeneratedImageCaptureRetention,
} from "@murphai/core";
import {
  HOSTED_EXECUTION_ASSISTANT_ASK_QUESTION_MAX_CODE_POINTS,
} from "@murphai/hosted-execution/contracts";
import {
  HOSTED_RUNTIME_PENDING_GROUP_SETUP_ROOM_CONTEXT_MAX_CODE_POINTS,
} from "@murphai/hosted-execution/pending-group-setup";
import {
  HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_MAX_CODE_POINTS,
  HOSTED_RUNTIME_GROUP_CONTEXT_HANDOFF_MAX_CODE_POINTS,
  HOSTED_RUNTIME_GROUP_DISCLOSURE_CURSOR_MAX_CODE_POINTS,
  HOSTED_RUNTIME_GROUP_DISCLOSURE_PERMISSION_TEXT_MAX_CODE_POINTS,
  HOSTED_RUNTIME_GROUP_JOIN_OFFER_LEGACY_MESSAGE_TEMPLATE,
  HOSTED_RUNTIME_GROUP_MEMBERSHIP_CURSOR_MAX_CODE_POINTS,
} from "@murphai/hosted-execution/runtime-control";
import {
  HOSTED_VAULT_SHARE_ACTIVITY_DISTANCE_PROJECTION_KIND,
  HOSTED_VAULT_SHARE_ACTIVITY_DISTANCE_SELECTOR_ACTIVITY_KINDS,
  HOSTED_VAULT_SHARE_ACTIVITY_MINUTES_PROJECTION_KIND,
  HOSTED_VAULT_SHARE_ACTIVITY_MINUTES_SELECTOR_ACTIVITY_KINDS,
  HOSTED_VAULT_SHARE_ACTIVITY_SESSION_COUNT_PROJECTION_KIND,
  HOSTED_VAULT_SHARE_ACTIVITY_SESSION_COUNT_SELECTOR_ACTIVITY_KINDS,
  HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES,
  HOSTED_VAULT_SHARE_HEART_RATE_ZONE_LABEL_MAX_LENGTH,
  HOSTED_VAULT_SHARE_HEART_RATE_ZONES_MAX_PER_DAY,
  HOSTED_VAULT_SHARE_SELECTABLE_PROJECTION_SCOPES,
  HOSTED_VAULT_SHARE_WORKOUTS_MAX_PER_DAY,
} from "@murphai/hosted-execution/vault-share";
import { describe, expect, it, vi } from "vitest";

import type { AssistantHostedToolContext } from "../src/assistant/hosted-tool-context.ts";
import { createAssistantGroupEmailOutboxTool } from "../src/assistant/group-email-outbox.ts";
import type {
  AssistantHostedGroupSharedReader,
  AssistantHostedPrivateImageUrlPublisher,
} from "../src/assistant/execution-context.ts";
import {
  normalizeAssistantExecutionContext,
} from "../src/assistant/execution-context.ts";
import {
  ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_RESULT_CODE_UNITS,
} from "../src/assistant/group-shared-read-limits.ts";
import {
  createAssistantOutboxIntent,
  listAssistantOutboxIntents,
  saveAssistantOutboxIntent,
} from "../src/assistant/outbox.ts";
import {
  buildAssistantGeneratedImageDeliveryTranscriptMarkerText,
  resolveAssistantGeneratedImageDelivery,
} from "../src/assistant/response-media.ts";
import {
  appendAssistantTranscriptEntries,
  listAssistantTranscriptEntries,
} from "../src/assistant/store.ts";
import type {
  AssistantAcceptedMessageTargetAuthorizer,
} from "../src/assistant/message-target-selection.ts";
import {
  executeMurphDynamicToolRequest,
  GROUP_ACCESS_FRESH_NATIVE_RESPONSE_HANDLING,
  MURPH_DYNAMIC_TOOLS,
  MURPH_GROUP_CHAT_TOOL,
  MURPH_GROUP_FAMILY_TOOLS,
  MURPH_GROUP_SHARED_READ_PERMISSION_OFFER_TOOL,
  MURPH_GROUP_SHARED_READ_TOOL,
  MURPH_GROUP_TOOL_FAMILY_ACTIONS,
  MURPH_GROUP_TOOL_NAME,
  MURPH_GROUP_TOOL_PROPERTIES,
  readMurphDynamicToolRequest,
  resolveMurphDynamicTools,
} from "../src/assistant-codex/dynamic-tools.ts";

function groupToolCall(
  argumentsValue: unknown,
  options: { callId?: string; id?: number } = {},
): Record<string, unknown> {
  return {
    id: options.id ?? "request-test",
    method: "item/tool/call",
    params: {
      arguments: argumentsValue,
      callId: options.callId ?? "call-test",
      namespace: "murph",
      threadId: "thread-test",
      tool: MURPH_GROUP_TOOL_NAME,
      turnId: "turn-test",
    },
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type GroupToolRequest = NonNullable<AssistantHostedToolContext["groupTool"]>["request"];
type GroupToolResponse = Awaited<ReturnType<GroupToolRequest>>;
type GroupPermissionOfferRequest = NonNullable<
  AssistantHostedToolContext["groupPermissionOfferTool"]
>["request"];
type GroupSharedReadRequest = AssistantHostedGroupSharedReader["request"];
type GroupEmailEffectRequest = NonNullable<
  AssistantHostedToolContext["groupEmailEffect"]
>["request"];

const webpBytes = new Uint8Array([
  0x52, 0x49, 0x46, 0x46,
  0x00, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50,
]);
const EARLIER_ASSISTANT_INPUT_ID = `ain_${"1".repeat(32)}`;
const FRESH_ASSISTANT_INPUT_ID = `ain_${"2".repeat(32)}`;
const SIGNED_PRIVATE_IMAGE_URL =
  `https://murph-hosted.cobuildwithus.workers.dev/private-media/v1/v1.${"a".repeat(16)}.${"b".repeat(32)}/group-avatar.png?exp=2000000000`;
const SIGNED_PRIVATE_JPEG_URL =
  SIGNED_PRIVATE_IMAGE_URL.replace("group-avatar.png", "group-avatar.jpg");
const GROUP_TOOL_INPUT_PROPERTIES =
  MURPH_GROUP_TOOL_PROPERTIES;

function maximumEscapedHeartRateZoneRecords() {
  const sources = Array.from({ length: 8 }, (_, index) => ({
    label: `${"x".repeat(78)}-${index}`,
    source: `${"x".repeat(78)}-${index}`,
  }));
  const records = Array.from({ length: 7 * sources.length }, (_, recordIndex) => {
    const dayIndex = Math.floor(recordIndex / sources.length);
    const date = `2026-07-${String(24 - dayIndex).padStart(2, "0")}`;
    const source = sources[recordIndex % sources.length];
    if (!source) {
      throw new Error("Missing bounded public source fixture.");
    }
    return {
      data: {
        date,
        zones: Array.from(
          { length: HOSTED_VAULT_SHARE_HEART_RATE_ZONES_MAX_PER_DAY },
          (_, zone) => ({
            durationMinutes: 0.0000030024105450300988,
            label: '"'.repeat(
              HOSTED_VAULT_SHARE_HEART_RATE_ZONE_LABEL_MAX_LENGTH,
            ),
            zone,
          }),
        ),
      },
      occurredAt: `${date}T00:00:00.000Z`,
      recordKey: `${date}.${source.source}`,
      source,
    };
  });
  return records;
}

function maximumSourceTaggedWorkoutRecords() {
  const date = "2026-07-18";
  const workouts = Array.from(
    { length: HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES },
    (_, sourceIndex) => {
      const source = `source-${sourceIndex}`;
      return Array.from(
        { length: HOSTED_VAULT_SHARE_WORKOUTS_MAX_PER_DAY },
        (_, workoutIndex) => ({
          kind: "running",
          minutes: 5,
          source: { label: source, source },
          startLocalMs: sourceIndex * 60_000 + workoutIndex,
        }),
      );
    },
  ).flat();

  return [{
    data: {
      calendarClosedThroughDate: date,
      date,
      timeSemantics: "canonical-event-zone-or-vault-zone.v0" as const,
      workouts,
    },
    occurredAt: `${date}T00:00:00.000Z`,
    recordKey: date,
  }];
}

describe("murph.group dynamic tool", () => {
  it("advertises the six focused families and their shared property contracts", () => {
    expect(MURPH_GROUP_FAMILY_TOOLS).toHaveLength(6);
    for (const familyTool of MURPH_GROUP_FAMILY_TOOLS) {
      expect(MURPH_DYNAMIC_TOOLS).toContain(familyTool);
    }
    expect(MURPH_DYNAMIC_TOOLS).not.toContain(MURPH_GROUP_SHARED_READ_TOOL);
    expect(MURPH_DYNAMIC_TOOLS)
      .not.toContain(MURPH_GROUP_SHARED_READ_PERMISSION_OFFER_TOOL);
    expect(GROUP_TOOL_INPUT_PROPERTIES).not.toHaveProperty(
      "response_destination",
    );
    expect(GROUP_TOOL_INPUT_PROPERTIES.question.maxLength)
      .toBe(HOSTED_EXECUTION_ASSISTANT_ASK_QUESTION_MAX_CODE_POINTS);
    expect(GROUP_TOOL_INPUT_PROPERTIES.permissionText.maxLength)
      .toBe(HOSTED_RUNTIME_GROUP_DISCLOSURE_PERMISSION_TEXT_MAX_CODE_POINTS);
    expect(
      GROUP_TOOL_INPUT_PROPERTIES.setup.properties
        .roomContextMarkdown.maxLength,
    ).toBe(HOSTED_RUNTIME_PENDING_GROUP_SETUP_ROOM_CONTEXT_MAX_CODE_POINTS);
    expect(GROUP_TOOL_INPUT_PROPERTIES)
      .not.toHaveProperty("requestedVaultShareProjectionScopes");
    expect(GROUP_TOOL_INPUT_PROPERTIES)
      .toHaveProperty("standaloneLink");
    expect(GROUP_TOOL_INPUT_PROPERTIES.projectionScopes.maxItems)
      .toBe(HOSTED_VAULT_SHARE_SELECTABLE_PROJECTION_SCOPES.length);
    const [
      fixedScopeSchema,
      minutesScopeSchema,
      distanceScopeSchema,
      sessionCountScopeSchema,
    ] = GROUP_TOOL_INPUT_PROPERTIES.projectionScopes.items.oneOf;
    expect(fixedScopeSchema.properties.projectionKind.enum)
      .toEqual(expect.arrayContaining([
        "sleep-times.v0",
        "deep-sleep-days.v0",
        "deep-sleep-sources-days.v1",
        "rem-sleep-days.v0",
        "rem-sleep-sources-days.v1",
        "steps-days.v0",
        "workouts.v0",
      ]));
    expect(minutesScopeSchema.properties.projectionKind.enum)
      .toEqual([HOSTED_VAULT_SHARE_ACTIVITY_MINUTES_PROJECTION_KIND]);
    expect(distanceScopeSchema.properties.projectionKind.enum)
      .toEqual([HOSTED_VAULT_SHARE_ACTIVITY_DISTANCE_PROJECTION_KIND]);
    expect(sessionCountScopeSchema.properties.projectionKind.enum)
      .toEqual([HOSTED_VAULT_SHARE_ACTIVITY_SESSION_COUNT_PROJECTION_KIND]);
    expect(minutesScopeSchema.properties.selector.properties.activityKind.enum)
      .toEqual([...HOSTED_VAULT_SHARE_ACTIVITY_MINUTES_SELECTOR_ACTIVITY_KINDS]);
    expect(distanceScopeSchema.properties.selector.properties.activityKind.enum)
      .toEqual([...HOSTED_VAULT_SHARE_ACTIVITY_DISTANCE_SELECTOR_ACTIVITY_KINDS]);
    expect(sessionCountScopeSchema.properties.selector.properties.activityKind.enum)
      .toEqual([...HOSTED_VAULT_SHARE_ACTIVITY_SESSION_COUNT_SELECTOR_ACTIVITY_KINDS]);
    expect(distanceScopeSchema.properties.selector.properties.activityKind.enum)
      .not.toContain("sleep");
    expect(sessionCountScopeSchema.properties.selector.properties.activityKind.enum)
      .not.toContain("sleep");
    expect(GROUP_TOOL_INPUT_PROPERTIES).not.toHaveProperty("messageTemplate");
  });

  it("exposes authorized group shared reads without a discovery round while keeping group_data mutations deferred", () => {
    const direct = resolveMurphDynamicTools({ groupAvailable: true, progressUpdateMode: "direct" });
    const group = resolveMurphDynamicTools({ groupAvailable: true, progressUpdateMode: "group" });
    const directData = direct.find((tool) => tool.name === "group_data");
    const groupData = group.find((tool) => tool.name === "group_data");
    const directReadShared = direct.find((tool) => tool.name === "group_read_shared");
    const groupReadShared = group.find((tool) => tool.name === "group_read_shared");
    expect(directData).toMatchObject({ deferLoading: true });
    expect(groupData).toMatchObject({ deferLoading: true });
    expect(directReadShared).toBeUndefined();
    expect(groupReadShared).toMatchObject({ deferLoading: false });
    expect(Object.keys(groupReadShared?.inputSchema.properties ?? {}).sort()).toEqual([
      "action", "audience", "freshness", "history", "participantId", "projectionScopes",
    ]);
    expect(groupData?.inputSchema.properties).not.toHaveProperty("history");
    expect(groupData?.inputSchema.properties).not.toHaveProperty("freshness");
    expect(group.filter((tool) => tool.name !== "group_read_shared").map((tool) => tool.name))
      .toEqual(direct.map((tool) => tool.name));
    expect(group.filter((tool) => tool.name.startsWith("group_") && tool.name !== "group_read_shared")
      .every((tool) => "deferLoading" in tool && tool.deferLoading === true)).toBe(true);
    expect(resolveMurphDynamicTools({ groupAvailable: false, progressUpdateMode: "group" })
      .some((tool) => tool.name === "group_data" || tool.name === "group_read_shared")).toBe(false);
  });

  it("advertises family-bounded schemas", () => {
    const expectedRootKeys = {
      group_consult: [
        "action", "context", "grantId", "membershipId", "message_ref",
        "question",
      ],
      group_data: [
        "action", "audience", "confidence", "date", "displayName", "factIndex", "freshness",
        "grantId", "history", "membershipId", "participantId", "message_ref", "metric", "note", "noteType", "permissionText",
        "privateQuestion", "projectionScopes", "standaloneLink", "title", "unit", "value",
      ],
      group_membership: [
        "action", "cursor", "disclosureGrantCursor", "enabled", "membershipId",
        "message_ref", "scope", "setup",
      ],
      group_usage: ["action", "message_ref", "policyCode", "policyCodes"],
      group_chat: [
        "action", "alt", "avatarPrompt", "avatarSource", "displayName", "imageRef",
        "outputFormat", "prompt", "quality", "referenceImageRefs", "size",
      ],
      group_email: ["action", "html", "subject", "text"],
    } as const;

    for (const tool of MURPH_GROUP_FAMILY_TOOLS) {
      expect(tool.deferLoading).toBe(true);
      if (tool.name === "group_consult") {
        expect(tool.inputSchema.oneOf).toHaveLength(
          MURPH_GROUP_TOOL_FAMILY_ACTIONS.group_consult.length,
        );
        expect(tool.inputSchema.oneOf.map(
          (branch) => branch.properties.action.enum[0],
        )).toEqual([...MURPH_GROUP_TOOL_FAMILY_ACTIONS.group_consult]);
        expect([
          ...new Set(tool.inputSchema.oneOf.flatMap(
            (branch) => Object.keys(branch.properties),
          )),
        ].sort()).toEqual([...expectedRootKeys.group_consult].sort());
        for (const branch of tool.inputSchema.oneOf) {
          expect(branch.additionalProperties).toBe(false);
          expect(branch.required).toContain("action");
          for (const forbiddenField of [
            "groupId", "memberId", "providerMessageId", "route", "sender",
          ]) {
            expect(branch.properties).not.toHaveProperty(forbiddenField);
          }
        }
        continue;
      }

      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.inputSchema.required).toEqual(["action"]);
      expect(tool.inputSchema.properties.action).toMatchObject({
        enum: MURPH_GROUP_TOOL_FAMILY_ACTIONS[tool.name],
      });
      expect(Object.keys(tool.inputSchema.properties).sort())
        .toEqual([...expectedRootKeys[tool.name]].sort());
      expect(tool.inputSchema).not.toHaveProperty("oneOf");
      for (const forbiddenField of [
        "groupId", "memberId", "providerMessageId", "route", "sender",
      ]) {
        expect(tool.inputSchema.properties).not.toHaveProperty(forbiddenField);
      }
    }
  });

  it("advertises the least-privileged group surface for the available ports", () => {
    const readerOnlyGroupTools = resolveMurphDynamicTools({
      groupAvailable: false,
      groupSharedReadAvailable: true,
    }).filter((tool) => tool.namespace === "murph" && tool.name === "group");

    expect(readerOnlyGroupTools).toEqual([MURPH_GROUP_SHARED_READ_TOOL]);
    expect(MURPH_GROUP_SHARED_READ_TOOL.inputSchema.properties.action.enum).toEqual([
      "read_shared",
    ]);
    const scheduledGroupTools = resolveMurphDynamicTools({
      groupAvailable: false,
      groupPermissionOfferAvailable: true,
      groupSharedReadAvailable: true,
    }).filter((tool) => tool.namespace === "murph" && tool.name === "group");
    expect(scheduledGroupTools).toEqual([
      MURPH_GROUP_SHARED_READ_PERMISSION_OFFER_TOOL,
    ]);
    expect(
      MURPH_GROUP_SHARED_READ_PERMISSION_OFFER_TOOL
        .inputSchema.properties.action.enum,
    ).toEqual(["read_shared", "offer_access"]);
    expect(
      Object.keys(
        MURPH_GROUP_SHARED_READ_PERMISSION_OFFER_TOOL.inputSchema.properties,
      ),
    ).toEqual(["participantId", "history", "action", "freshness", "projectionScopes"]);

    expect(resolveMurphDynamicTools({
      groupAvailable: false,
      groupPermissionOfferAvailable: true,
      groupSharedReadAvailable: false,
    }).filter((tool) => tool.namespace === "murph" && tool.name === "group"))
      .toEqual([]);

    const fullGroupTools = resolveMurphDynamicTools({
      groupAvailable: true,
      groupSharedReadAvailable: true,
    }).filter((tool) =>
      tool.namespace === "murph" && tool.name.startsWith("group_")
    );
    expect(fullGroupTools).toEqual(MURPH_GROUP_FAMILY_TOOLS);
    expect(resolveMurphDynamicTools({
      groupAvailable: true,
      groupSharedReadAvailable: true,
    }).filter((tool) => tool.namespace === "murph" && tool.name === "group"))
      .toEqual([]);
  });

  it("parses the chat-scoped actions without accepting a model-supplied thread target", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage",
    }))).toMatchObject({
      kind: "group",
      request: { action: "read_usage" },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage_referral",
    }))).toMatchObject({
      kind: "group",
      request: { action: "read_usage_referral" },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "arm_usage_referral",
      policyCodes: [
        "new_person_activation_v1",
        "active_group_v1",
      ],
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "arm_usage_referral",
        policyCodes: [
          "new_person_activation_v1",
          "active_group_v1",
        ],
      },
    });
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "arm_usage_referral",
      policyCodes: ["active_group_v1", "active_group_v1"],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "cancel_usage_referral",
      policyCode: "new_person_activation_v1",
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "cancel_usage_referral",
        policyCode: "new_person_activation_v1",
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_chat_name",
    }))).toMatchObject({
      kind: "group",
      request: { action: "read_chat_name" },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "prepare_next_group",
    }))).toMatchObject({
      kind: "group",
      request: { action: "prepare_next_group" },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_chat_participants",
    }))).toMatchObject({
      kind: "group",
      request: { action: "read_chat_participants" },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
    }))).toMatchObject({
      kind: "group",
      request: { action: "share_contact_card" },
    });

    // The vCard has no recipient-visible alt channel, so the schema must not
    // offer the model an alt field that would be discarded before delivery.
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      avatarAlt: "A friendly Murph portrait",
      avatarPrompt: "A friendly square portrait of Murph",
    }))?.kind).toBe("invalid-tool-arguments");

    // Photo quality is not a member-visible choice, so the schema must not
    // offer the model a hidden latency/cost/fidelity control.
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      avatarPrompt: "A friendly square portrait of Murph",
      avatarQuality: "high",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      avatarPrompt: "A friendly square portrait of Murph",
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "share_contact_card",
        avatar: {
          source: "generate",
          args: {
            alt: null,
            outputFormat: "jpeg",
            prompt: "A friendly square portrait of Murph",
            quality: "medium",
            referenceImageRefs: [],
            size: "1024x1024",
          },
        },
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      displayName: "Sunday Sleep Crew",
      projectionScopes: [{ projectionKind: "sleep-times.v0" }],
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "offer_access",
        displayName: "Sunday Sleep Crew",
        projectionScopes: [{ projectionKind: "sleep-times.v0" }],
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "revoke_own_email_share",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "revoke_own_email_share",
        messageRef: FRESH_ASSISTANT_INPUT_ID,
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      linqThread: { chatId: "chat_hijack" },
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      messageTemplate: "Model-authored consent copy must not cross the boundary.",
      linqThread: { chatId: "chat_hijack" },
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_chat_participants",
      chatId: "chat_hijack",
    }))?.kind).toBe("invalid-tool-arguments");

    for (const invalid of [
      { action: "revoke_own_email_share" },
      {
        action: "revoke_own_email_share",
        message_ref: FRESH_ASSISTANT_INPUT_ID,
        memberId: "model-supplied",
      },
      {
        action: "revoke_own_email_share",
        message_ref: FRESH_ASSISTANT_INPUT_ID,
        participant: { senderHandle: "+15551110003", source: "linq" },
      },
      {
        action: "revoke_own_email_share",
        message_ref: FRESH_ASSISTANT_INPUT_ID,
        selfOptOut: { senderHandle: "member@example.test", source: "email" },
      },
      { action: "revoke_own_email_share", message_ref: "provider-message-id" },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall(invalid))?.kind)
        .toBe("invalid-tool-arguments");
    }
  });

  it("keeps fresh current-sender actions limited to one exact Message ref", () => {
    expect(GROUP_TOOL_INPUT_PROPERTIES)
      .not.toHaveProperty("messageRef");
    expect(GROUP_TOOL_INPUT_PROPERTIES.message_ref)
      .toMatchObject({ pattern: "^ain_[0-9a-f]{32}$" });
    expect(GROUP_TOOL_INPUT_PROPERTIES)
      .not.toHaveProperty("response_destination");

    for (const [action, audience] of [
      ["ask_current_sender", "group"],
      ["ask_current_sender_privately", "current_sender"],
    ] as const) {
      expect(readMurphDynamicToolRequest(groupToolCall({
        action,
        message_ref: FRESH_ASSISTANT_INPUT_ID,
      }))).toMatchObject({
        kind: "group",
        request: {
          action: "ask_current_sender",
          audience,
          messageRef: FRESH_ASSISTANT_INPUT_ID,
          mode: "new",
        },
      });
      for (const invalid of [
        { action },
        {
          action,
          message_ref: FRESH_ASSISTANT_INPUT_ID,
          response_destination: audience,
        },
      ]) {
        expect(readMurphDynamicToolRequest(groupToolCall(invalid)))
          .toMatchObject({ kind: "invalid-tool-arguments", errorCode: "invalid_group_arguments" });
      }
    }

    for (const action of [
      "create_signup_referral_link",
      "revoke_own_email_share",
    ] as const) {
      expect(readMurphDynamicToolRequest(groupToolCall({
        action,
        message_ref: FRESH_ASSISTANT_INPUT_ID,
      }))).toMatchObject({
        kind: "group",
        request: {
          action,
          messageRef: FRESH_ASSISTANT_INPUT_ID,
        },
      });
      expect(readMurphDynamicToolRequest(groupToolCall({
        action,
        messageRef: FRESH_ASSISTANT_INPUT_ID,
      }))).toMatchObject({ kind: "invalid-tool-arguments", errorCode: "invalid_group_arguments" });
      expect(readMurphDynamicToolRequest(groupToolCall({
        action,
        memberId: "model-supplied",
        message_ref: FRESH_ASSISTANT_INPUT_ID,
      }))).toMatchObject({ kind: "invalid-tool-arguments", errorCode: "invalid_group_arguments" });
    }
  });

  it("creates a direct signup link only from fresh user input and returns the exact server result", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "create_signup_referral_link",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected signup referral request.");
    }
    const response = {
      action: "create_signup_referral_link" as const,
      result: {
        expiresAt: "2026-08-06T12:00:00.000Z",
        signupUrl: "https://www.withmurph.ai/join/server-issued",
        status: "ok" as const,
      },
    };
    const groupRequest = vi.fn<GroupToolRequest>(async () => response);
    const currentUserActionScope = () => ({
      acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
      conversationId: "conversation_private",
      conversationScope: "direct" as const,
      inboundMailboxItemIds: ["mailbox_private"],
      originSessionId: "session_private",
      recipientKey: "recipient_private",
    });

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope,
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(groupRequest).toHaveBeenCalledWith({
      action: "create_signup_referral_link",
    });
    expect(readGroupToolPayload(result)).toEqual(response);

    const rejectedRequest = vi.fn<GroupToolRequest>();
    const rejected = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => null,
        groupRequest: rejectedRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(rejected.rpcResult.success).toBe(false);
    expect(rejectedRequest).not.toHaveBeenCalled();

    const unverifiedRequest = vi.fn<GroupToolRequest>();
    const unverified = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_external",
          conversationScope: "unverified-external",
          inboundMailboxItemIds: ["mailbox_external"],
          originSessionId: "session_external",
          recipientKey: "recipient_external",
        }),
        groupRequest: unverifiedRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(unverified.rpcResult.success).toBe(false);
    expect(unverifiedRequest).not.toHaveBeenCalled();
  });

  it("binds a group signup link to the request-bearing accepted message", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "create_signup_referral_link",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected signup referral request.");
    }
    const participant = {
      assistantInputId: FRESH_ASSISTANT_INPUT_ID,
      senderHandle: "+15551110003",
      source: "linq" as const,
    };
    const authorizeAcceptedMessageTarget: AssistantAcceptedMessageTargetAuthorizer =
      vi.fn(async ({ messageRef }) =>
        messageRef === FRESH_ASSISTANT_INPUT_ID
          ? { participant, targetInputId: FRESH_ASSISTANT_INPUT_ID }
          : null);
    const response = {
      action: "create_signup_referral_link" as const,
      result: {
        expiresAt: "2026-08-06T12:00:00.000Z",
        signupUrl: "https://www.withmurph.ai/join/group-server-issued",
        status: "ok" as const,
      },
    };
    const groupRequest = vi.fn<GroupToolRequest>(async () => response);

    const result = await executeMurphDynamicToolRequest({
      authorizeAcceptedMessageTarget,
      deliveryContextOrdinal: 0,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [EARLIER_ASSISTANT_INPUT_ID, FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_one", "mailbox_two"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(authorizeAcceptedMessageTarget).toHaveBeenCalledWith({
      action: "participant-effect",
      deliveryContextOrdinal: 0,
      messageRef: FRESH_ASSISTANT_INPUT_ID,
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "create_signup_referral_link",
      participant,
    });
    expect(readGroupToolPayload(result)).toEqual(response);
  });

  it.each(
    ["create_signup_referral_link", "read_usage_referral"].flatMap((action) => [
      { action, label: "no message ref", messageRef: undefined, authorizerCalls: 0 },
      { action, label: "a ref outside the accepted input set", messageRef: EARLIER_ASSISTANT_INPUT_ID, authorizerCalls: 0 },
      { action, label: "an accepted ref without participant authority", messageRef: FRESH_ASSISTANT_INPUT_ID, authorizerCalls: 1 },
    ]),
  )("rejects $action with $label", async ({ action, messageRef, authorizerCalls }) => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action,
      ...(messageRef ? { message_ref: messageRef } : {}),
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected signup referral request.");
    }
    const authorizeAcceptedMessageTarget = vi.fn(async () => null);
    const groupRequest = vi.fn<GroupToolRequest>();

    const result = await executeMurphDynamicToolRequest({
      authorizeAcceptedMessageTarget,
      deliveryContextOrdinal: 0,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_group"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(result.rpcResult.contentItems).toEqual([{
      type: "inputText",
      text: action === "create_signup_referral_link"
        ? "group signup referral links require the exact accepted Message ref from the requesting participant"
        : "group usage options require the exact accepted Message ref from the requesting participant",
    }]);
    expect(authorizeAcceptedMessageTarget).toHaveBeenCalledTimes(authorizerCalls);
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("binds a group referral read to the request-bearing accepted message", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage_referral",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const participant = {
      assistantInputId: FRESH_ASSISTANT_INPUT_ID,
      senderHandle: "+15551110003",
      source: "linq" as const,
    };
    const authorizeAcceptedMessageTarget: AssistantAcceptedMessageTargetAuthorizer =
      vi.fn(async ({ messageRef }) =>
        messageRef === FRESH_ASSISTANT_INPUT_ID
          ? { participant, targetInputId: FRESH_ASSISTANT_INPUT_ID }
          : null);
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "read_usage_referral",
      result: {
        referral: null,
        status: "unavailable",
        unavailableReason: "synthetic",
      },
    }));

    const result = await executeMurphDynamicToolRequest({
      authorizeAcceptedMessageTarget,
      deliveryContextOrdinal: 0,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [EARLIER_ASSISTANT_INPUT_ID, FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_one", "mailbox_two"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(authorizeAcceptedMessageTarget).toHaveBeenCalledWith({
      action: "participant-effect",
      deliveryContextOrdinal: 0,
      messageRef: FRESH_ASSISTANT_INPUT_ID,
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "read_usage_referral",
      participant,
    });
  });

  it("selects the request-bearing message_ref from two accepted group senders", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "revoke_own_email_share",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const earlierParticipant = {
      assistantInputId: EARLIER_ASSISTANT_INPUT_ID,
      senderHandle: "+15551110002",
      source: "linq" as const,
    };
    const participant = {
      assistantInputId: FRESH_ASSISTANT_INPUT_ID,
      senderHandle: "+15551110003",
      source: "linq" as const,
    };
    const authorizeAcceptedMessageTarget: AssistantAcceptedMessageTargetAuthorizer =
      vi.fn(async ({ messageRef }) => {
        if (messageRef === EARLIER_ASSISTANT_INPUT_ID) {
          return {
            participant: earlierParticipant,
            targetInputId: EARLIER_ASSISTANT_INPUT_ID,
          };
        }
        if (messageRef === FRESH_ASSISTANT_INPUT_ID) {
          return {
            participant,
            targetInputId: FRESH_ASSISTANT_INPUT_ID,
          };
        }
        return null;
      });
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "revoke_own_email_share",
      result: { revokedCount: 1, status: "revoked" },
    }));

    const result = await executeMurphDynamicToolRequest({
      authorizeAcceptedMessageTarget,
      deliveryContextOrdinal: 0,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [EARLIER_ASSISTANT_INPUT_ID, FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_one", "mailbox_two"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(authorizeAcceptedMessageTarget).toHaveBeenCalledWith({
      action: "participant-effect",
      deliveryContextOrdinal: 0,
      messageRef: FRESH_ASSISTANT_INPUT_ID,
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "revoke_own_email_share",
      participant,
    });
  });

  it.each([
    ["missing authorizer", null],
    ["invented ref", async () => null],
    [
      "cross-message participant",
      async () => ({
        participant: {
          assistantInputId: EARLIER_ASSISTANT_INPUT_ID,
          senderHandle: "+15551110002",
          source: "linq" as const,
        },
        targetInputId: FRESH_ASSISTANT_INPUT_ID,
      }),
    ],
  ])("fails closed for email-share revocation with %s", async (
    _case,
    authorizeAcceptedMessageTarget,
  ) => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "revoke_own_email_share",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>();

    const result = await executeMurphDynamicToolRequest({
      authorizeAcceptedMessageTarget,
      deliveryContextOrdinal: 0,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_group"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("keeps a committed referral arm recovery result tool-successful", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "arm_usage_referral",
      policyCodes: ["new_person_activation_v1"],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "arm_usage_referral",
      result: {
        referral: null,
        status: "unavailable",
        unavailableReason:
          "usage_referral_arm_applied_snapshot_unavailable",
      },
    }));

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_private",
          conversationScope: "direct",
          inboundMailboxItemIds: ["mailbox_private"],
          originSessionId: "session_private",
          recipientKey: "recipient_private",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual({
      action: "arm_usage_referral",
      result: {
        referral: null,
        status: "unavailable",
        unavailableReason:
          "usage_referral_arm_applied_snapshot_unavailable",
      },
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "arm_usage_referral",
      policyCodes: ["new_person_activation_v1"],
    });
  });

  it("allows next-group preparation only from fresh private text input", async () => {
    const setup = {
      roomContextMarkdown: "Keep this room low-key.",
      style: {
        personality: { humor: 2 },
        tone: "casual",
      },
    } as const;
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "prepare_next_group",
      setup,
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "prepare_next_group",
      result: {
        expiresAt: "2026-07-29T18:30:00.000Z",
        setup: {},
        status: "prepared",
      },
    }));
    const freshDirectScope = () => ({
      acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
      conversationId: "conversation_private",
      conversationScope: "direct" as const,
      inboundMailboxItemIds: ["mailbox_private"],
      originSessionId: "session_private",
      recipientKey: "recipient_private",
    });
    const run = async (input: {
      conversationScope?: "direct" | "group";
      returnContactKind?: "email" | "text";
    }) => executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentHostedDeliveryContext: () => ({
          conversationId: "conversation_private",
          recipientKey: "recipient_private",
          returnContactKind: input.returnContactKind ?? "text",
        }),
        currentUserActionScope: input.conversationScope === "group"
          ? () => ({ ...freshDirectScope(), conversationScope: "group" })
          : freshDirectScope,
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect((await run({})).rpcResult.success).toBe(true);
    expect(groupRequest).toHaveBeenCalledExactlyOnceWith({
      action: "prepare_next_group",
      setup,
    });
    expect((await run({ conversationScope: "group" })).rpcResult.success)
      .toBe(false);
    expect((await run({ returnContactKind: "email" })).rpcResult.success)
      .toBe(false);
    expect(groupRequest).toHaveBeenCalledTimes(1);
  });

  it("parses set_chat_avatar arguments without accepting model-supplied URLs or targets", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "set_chat_avatar",
      avatarSource: "generate",
      prompt: "A clean square badge for our running group",
      referenceImageRefs: ["raw/inbox/reference.png"],
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "set_chat_avatar",
        avatar: {
          source: "generate",
          args: {
            alt: null,
            outputFormat: "webp",
            prompt: "A clean square badge for our running group",
            quality: "medium",
            referenceImageRefs: ["raw/inbox/reference.png"],
            size: "1024x1024",
          },
        },
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "set_chat_avatar",
      alt: "Group avatar",
      avatarSource: "image_ref",
      imageRef: "raw/inbox/avatar.png",
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "set_chat_avatar",
        avatar: {
          alt: "Group avatar",
          imageRef: "raw/inbox/avatar.png",
          source: "image_ref",
        },
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "set_chat_avatar",
      avatarSource: "generate",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "set_chat_avatar",
      avatarSource: "image_ref",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "set_chat_avatar",
      avatarSource: "image_ref",
      groupChatIconUrl: "https://example.com/avatar.png",
      imageRef: "raw/inbox/avatar.png",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "set_chat_avatar",
      avatarSource: "image_ref",
      chatId: "chat_hijack",
      imageRef: "raw/inbox/avatar.png",
    }))?.kind).toBe("invalid-tool-arguments");
  });

  it("passes the bounded included-usage progress field through to the model", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const response = {
      action: "read_usage" as const,
      result: {
        status: "ok" as const,
        usage: {
          fundingNeeded: false,
          fundingUrl: null,
          includedUsageUsedPercent: 64,
        },
      },
    };
    const groupRequest = vi.fn<GroupToolRequest>(async () => response);

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(groupRequest).toHaveBeenCalledWith({ action: "read_usage" });
    expect(readGroupToolPayload(result)).toEqual(response);
  });

  it("parses read_current arguments", () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_current",
    }));

    expect(request).toMatchObject({
      kind: "group",
      request: { action: "read_current" },
    });
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_current",
      disclosureGrantCursor: "disclosure_page_2",
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "read_current",
        disclosureGrantCursor: "disclosure_page_2",
      },
    });
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_current",
      linqSenderHandles: ["member@example.test"],
    }))?.kind).toBe("invalid-tool-arguments");
  });

  it("redacts member identity from a successful read_current result", async () => {
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "read_current",
      result: {
        group: {
          displayName: "Challenge group",
          id: "group_challenge",
          kind: "friends",
          memberCount: 4,
          members: [
            {
              disclosureGrants: [],
              grantedVaultShareProjectionKinds: ["profile-name.v0", "steps-days.v0"],
              grantedVaultShareProjectionScopes: [
                { projectionKind: "profile-name.v0" },
                { projectionKind: "steps-days.v0" },
              ],
              handle: "+15551110003",
              memberId: "global_member_id",
              role: "owner",
            },
            ...["global_member_b", "global_member_c"].map((memberId) => ({
              disclosureGrants: [],
              grantedVaultShareProjectionKinds: ["profile-name.v0" as const],
              grantedVaultShareProjectionScopes: [
                { projectionKind: "profile-name.v0" as const },
              ],
              handle: null,
              memberId,
              role: "member",
            })),
            {
              disclosureGrants: [{
                grantId: "hdg_member_d",
                permissionText: "Their training plan",
              }],
              grantedVaultShareProjectionKinds: ["profile-name.v0"],
              grantedVaultShareProjectionScopes: [{ projectionKind: "profile-name.v0" }],
              handle: null,
              memberId: "global_member_d",
              role: "member",
            },
          ],
          requestedVaultShareProjectionKinds: ["steps-days.v0"],
          requestedVaultShareProjectionScopes: [{ projectionKind: "steps-days.v0" }],
          status: "active",
        },
        status: "ok",
      },
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_current",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    // Kind lists, the internal group id and the membership-wide profile-name
    // scope are left out; identical anonymous members share one counted row,
    // and a member with a grant keeps its own row.
    expect(readGroupToolPayload(result)).toEqual({
      action: "read_current",
      result: {
        group: {
          displayName: "Challenge group",
          kind: "friends",
          memberCount: 4,
          members: [
            {
              grantedVaultShareProjectionScopes: [{ projectionKind: "steps-days.v0" }],
              role: "owner",
            },
            { count: 2, grantedVaultShareProjectionScopes: [], role: "member" },
            {
              disclosureGrants: [{
                grantId: "hdg_member_d",
                permissionText: "Their training plan",
              }],
              grantedVaultShareProjectionScopes: [],
              role: "member",
            },
          ],
          requestedVaultShareProjectionScopes: [{ projectionKind: "steps-days.v0" }],
          status: "active",
        },
        status: "ok",
      },
    });
    const modelPayload = JSON.stringify(readGroupToolPayload(result));
    expect(modelPayload).not.toContain("group_challenge");
    expect(modelPayload).not.toContain("global_member");
    expect(modelPayload).not.toContain("memberId");
    expect(modelPayload).not.toContain("+15551110003");
    expect(modelPayload).not.toContain("handle");
  });

  it("projects advisory names as display names without changing alternatives", async () => {
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "read_chat_participants",
      result: {
        participants: [
          {
            handle: "+15551110003",
            hasOwnMurph: true,
            ownerAdvisoryName: "Alex R.",
          },
          {
            handle: "+15551110004",
            hasOwnMurph: false,
            ownerAdvisoryName: "Jordan P. / Riley P.",
          },
        ],
        status: "ok",
      },
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_chat_participants",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(readGroupToolPayload(result)).toEqual({
      action: "read_chat_participants",
      result: {
        participants: [{
          handle: "+15551110003",
          hasOwnMurph: true,
          displayName: "Alex R.",
        }, {
          handle: "+15551110004",
          hasOwnMurph: false,
          displayName: "Jordan P. / Riley P.",
        }],
        status: "ok",
      },
    });
    expect(JSON.stringify(readGroupToolPayload(result))).not.toContain(
      "ownerAdvisoryName",
    );
    expect(JSON.stringify(readGroupToolPayload(result))).not.toContain(
      "unverifiedOwnerContactLabel",
    );
  });

  it("uses the existing metric scope for bounded participant history, including detached reads", async () => {
    expect(JSON.stringify(MURPH_GROUP_SHARED_READ_TOOL.inputSchema)).not.toContain("historyDays");
    const args = {
      action: "read_shared", participantId: "participant_history",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
      history: { fromDate: "2026-06-21", throughDate: "2026-09-18" },
    };
    const request = readMurphDynamicToolRequest(groupToolCall(args));
    expect(request).toMatchObject({ kind: "group", request: args });
    for (const invalid of [
      { ...args, participantId: undefined },
      { ...args, history: { fromDate: "2026-06-20", throughDate: "2026-09-18" } },
      { ...args, projectionScopes: [{ projectionKind: "steps-days.v0", historyDays: 90 }] },
      { ...args, projectionScopes: [...args.projectionScopes, { projectionKind: "activity-days.v0" }] },
      { ...args, freshness: [{ projectionScopeKey: "steps-days.v0", date: "2026-09-18" }] },
      { ...args, audience: "group_email" },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall(invalid))?.kind).toBe("invalid-tool-arguments");
    }
    if (!request || request.kind !== "group") throw new Error("Expected history read");
    const groupSharedReadRequest = vi.fn(async () => ({ status: "ok" as const, members: [], requestedProjectionScopeKeys: ["steps-days.v0"] }));
    await executeMurphDynamicToolRequest({
      env: {}, fetchImpl: fetch, hostedToolContext: createGroupHostedToolContext({ groupSharedReadRequest, groupToolAvailable: false }),
      nextUsageOrdinal: () => 1, progressDelivery: null, request, vaultRoot: null,
    });
    expect(groupSharedReadRequest).toHaveBeenCalledExactlyOnceWith({
      includeCompanionPresence: true,
      projectionScopes: args.projectionScopes, participantId: args.participantId, history: args.history,
    });
  });

  it("attaches reporting history to its own projection without inventing device state", async () => {
    const projectionScopes = [{ projectionKind: "sleep-duration-days.v0" as const }];
    const freshness = [{ projectionScopeKey: "sleep-duration-days.v0", date: "2026-08-04" }];
    const groupSharedReadRequest = vi.fn(async () => ({
      status: "ok" as const, requestedProjectionScopeKeys: ["sleep-duration-days.v0"],
      freshness: { checkedAt: "2026-08-04T14:20:00.000Z", refreshStatus: "requested" as const },
      members: ["recent", "absent", "new"].map((kind, index) => ({
        displayName: `Reporter ${index}`, participantId: `participant_${index}`, memberId: `member_${index}`, currentTurnHandles: [],
        projections: [{ projectionScope: projectionScopes[0]!, projectionScopeKey: "sleep-duration-days.v0",
          grantStatus: "granted" as const, dataStatus: "available" as const,
          grantedAt: kind === "new" ? "2026-08-03T00:00:00.000Z" : "2026-07-01T00:00:00.000Z",
          records: kind === "recent" ? [{ recordKey: "previous", occurredAt: "2026-08-03T00:00:00.000Z",
            data: { date: "2026-08-03", metricKey: "total-sleep-minutes", value: 435, unit: "minutes" } }] : [],
        }],
      })),
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({ action: "read_shared", projectionScopes, freshness }));
    if (!request) throw new Error("Expected shared read");
    const result = await executeMurphDynamicToolRequest({
      env: {}, fetchImpl: fetch, hostedToolContext: createGroupHostedToolContext({ groupSharedReadRequest, groupToolAvailable: false }),
      nextUsageOrdinal: () => 1, progressDelivery: null, request, vaultRoot: null,
    });
    expect(readGroupToolPayload(result)).toMatchObject({ result: { members: ["recent_reporting", "no_recent_reporting", "unknown_history"].map((reportingHistory, index) => ({
      participantId: `participant_${index}`, projections: { "sleep-duration-days.v0": {
        reportingGaps: [{ date: "2026-08-04", reportingHistory }],
      } },
    })) } });
    expect(JSON.stringify(readGroupToolPayload(result))).not.toMatch(/disconnected|connectionId/);
  });

  it("preserves wearable freshness through parsing, execution, and the model result", async () => {
    const freshness = [{ projectionScopeKey: "sleep-duration-days.v0", date: "2026-08-04" }];
    const projectionScopes = [{ projectionKind: "sleep-duration-days.v0" as const }];
    const metadata = { checkedAt: "2026-08-04T14:20:00.000Z", refreshStatus: "requested" as const };
    const request = readMurphDynamicToolRequest(groupToolCall({ action: "read_shared", projectionScopes, freshness }));
    expect(request).toMatchObject({ kind: "group", request: { freshness } });
    if (!request || request.kind !== "group") throw new Error("Expected group read.");
    const groupSharedReadRequest = vi.fn(async () => ({ status: "ok" as const, members: [], requestedProjectionScopeKeys: ["sleep-duration-days.v0"], freshness: metadata }));
    const result = await executeMurphDynamicToolRequest({
      env: {}, fetchImpl: fetch, hostedToolContext: createGroupHostedToolContext({ groupSharedReadRequest, groupToolAvailable: false }),
      nextUsageOrdinal: () => 1, progressDelivery: null, request, vaultRoot: null,
    });
    expect(groupSharedReadRequest).toHaveBeenCalledWith({ includeCompanionPresence: true, projectionScopes, freshness });
    expect(readGroupToolPayload(result)).toMatchObject({ result: { freshness: metadata } });
    expect(MURPH_GROUP_SHARED_READ_PERMISSION_OFFER_TOOL.inputSchema.properties).toHaveProperty("freshness");
    expect(MURPH_GROUP_SHARED_READ_TOOL.inputSchema.properties).not.toHaveProperty("freshness");
    for (const invalid of [
      { audience: "group_email", freshness },
      { freshness: [{ ...freshness[0], date: "2026-02-30" }] },
      { freshness: [{ ...freshness[0], projectionScopeKey: "steps-days.v0" }] },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall({ action: "read_shared", projectionScopes, ...invalid }))).not.toMatchObject({ kind: "group" });
    }
  });

  it("parses a bounded exact shared-data read without model-supplied authority", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [
        { projectionKind: "steps-days.v0" },
        { projectionKind: "device-sync-status.v0" },
      ],
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "read_shared",
        projectionScopes: [
          { projectionKind: "steps-days.v0" },
          { projectionKind: "device-sync-status.v0" },
        ],
      },
      toolCallId: "call-test",
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [
        { projectionKind: "deep-sleep-days.v0" },
        { projectionKind: "rem-sleep-days.v0" },
        { projectionKind: "workouts.v0" },
      ],
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "read_shared",
        projectionScopes: [
          { projectionKind: "deep-sleep-days.v0" },
          { projectionKind: "rem-sleep-days.v0" },
          { projectionKind: "workouts.v0" },
        ],
      },
    });

    for (const invalid of [
      { action: "read_shared", projectionScopes: [] },
      {
        action: "read_shared",
        projectionScopes: [
          { projectionKind: "steps-days.v0" },
          { projectionKind: "sleep-times.v0" },
          { projectionKind: "device-sync-status.v0" },
          { projectionKind: "hrv-days.v0" },
        ],
      },
      {
        action: "read_shared",
        projectionScopes: [
          { projectionKind: "steps-days.v0" },
          { projectionKind: "steps-days.v0" },
        ],
      },
      {
        action: "read_shared",
        projectionScopes: [{ projectionKind: "profile-name.v0" }],
      },
      {
        action: "read_shared",
        linqSenderHandles: ["member@example.test"],
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
      },
      {
        action: "read_shared",
        memberId: "member_hijack",
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
      },
      {
        action: "read_shared",
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
        shareId: "share_hijack",
      },
      {
        action: "read_shared",
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
        runtimeMemberId: "runtime_hijack",
      },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall(invalid))?.kind)
        .toBe("invalid-tool-arguments");
    }
  });

  it("normalizes a mixed shared read without exposing global member ids", async () => {
    const response = {
      members: [
        {
          currentTurnHandles: ["+15551110001"],
          displayName: "Alex",
          memberId: "member_a",
          participantId: "participant_a",
          trustedOnlyMemberField: "shared_member_internal",
          projections: [
            {
              dataStatus: "available" as const,
              grantedAt: "2026-07-31T12:30:00.000Z",
              grantStatus: "granted" as const,
              projectionScope: { projectionKind: "steps-days.v0" as const },
              projectionScopeKey: "steps-days.v0",
              records: [{
                data: {
                  date: "2026-07-18",
                  metricKey: "steps" as const,
                  unit: "count",
                  value: 8_001,
                },
                occurredAt: "2026-07-18T00:00:00.000Z",
                recordKey: "2026-07-18.garmin",
                source: { label: "Garmin", source: "garmin" },
              }],
            },
            {
              dataStatus: "missing" as const,
              grantedAt: null,
              grantStatus: "not_granted" as const,
              projectionScope: { projectionKind: "device-sync-status.v0" as const },
              projectionScopeKey: "device-sync-status.v0",
              records: [],
            },
            {
              dataStatus: "available" as const,
              grantedAt: "2026-07-31T12:31:00.000Z",
              grantStatus: "granted" as const,
              projectionScope: { projectionKind: "workouts.v0" as const },
              projectionScopeKey: "workouts.v0",
              records: [{
                data: {
                  calendarClosedThroughDate: "2026-07-18",
                  date: "2026-07-18",
                  timeSemantics: "canonical-event-zone-or-vault-zone.v0" as const,
                  workouts: [{
                    kind: "running",
                    minutes: 45,
                    source: { label: "Garmin", source: "garmin" },
                    startLocalMs: 23_400_000,
                  }],
                },
                occurredAt: "2026-07-18T00:00:00.000Z",
                recordKey: "2026-07-18",
              }],
            },
          ],
        },
        {
          currentTurnHandles: ["member-b@example.test"],
          displayName: "Alex",
          memberId: "member_b",
          participantId: "participant_b",
          projections: [
            {
              dataStatus: "pending" as const,
              grantedAt: "2026-07-31T12:32:00.000Z",
              grantStatus: "granted" as const,
              projectionScope: { projectionKind: "steps-days.v0" as const },
              projectionScopeKey: "steps-days.v0",
              records: [],
            },
            {
              dataStatus: "available" as const,
              grantedAt: "2026-07-31T12:33:00.000Z",
              grantStatus: "granted" as const,
              projectionScope: { projectionKind: "device-sync-status.v0" as const },
              projectionScopeKey: "device-sync-status.v0",
              records: [{
                data: {
                  observedAt: "2026-07-18T00:00:00.000Z",
                  sources: [],
                },
                occurredAt: "2026-07-18T00:00:00.000Z",
                recordKey: "device-sync-status",
              }],
            },
            {
              dataStatus: "missing" as const,
              grantedAt: null,
              grantStatus: "not_granted" as const,
              projectionScope: { projectionKind: "workouts.v0" as const },
              projectionScopeKey: "workouts.v0",
              records: [],
            },
          ],
        },
      ],
      requestedProjectionScopeKeys: [
        "steps-days.v0",
        "device-sync-status.v0",
        "workouts.v0",
      ],
      status: "ok" as const,
      trustedOnlyResultField: "shared_result_internal",
    };
    const groupSharedReadRequest = vi.fn(async () => response);
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [
        { projectionKind: "steps-days.v0" },
        { projectionKind: "device-sync-status.v0" },
        { projectionKind: "workouts.v0" },
      ],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(groupSharedReadRequest).toHaveBeenCalledWith({
      includeCompanionPresence: true,
      projectionScopes: [
        { projectionKind: "steps-days.v0" },
        { projectionKind: "device-sync-status.v0" },
        { projectionKind: "workouts.v0" },
      ],
    });
    const toolText = result.rpcResult.contentItems[0];
    if (!toolText || toolText.type !== "inputText") {
      throw new Error("Expected text tool payload.");
    }
    expect(toolText.text).not.toContain("member_a");
    expect(toolText.text).not.toContain("member_b");
    expect(toolText.text).not.toContain("memberId");
    expect(toolText.text).not.toContain("shared_member_internal");
    expect(toolText.text).not.toContain("shared_result_internal");
    expect(toolText.text).toContain('"participantId":"participant_a"');
    expect(toolText.text).toContain('"participantId":"participant_b"');
    expect(toolText.text.length)
      .toBeLessThanOrEqual(
        ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_RESULT_CODE_UNITS,
      );
    const payload = readGroupToolPayload(result);
    expect(payload).toMatchObject({
      action: "read_shared",
      result: {
        members: [
          {
            currentTurnHandles: ["+15551110001"],
            displayName: "Alex",
            participantId: "participant_a",
            // Keyed by scope, and the granted/data pair collapses to the one
            // status the model actually acts on. A record is its data plus
            // its source label; the scope's one unit is stated once.
            projections: {
              "steps-days.v0": {
                grantedAt: "2026-07-31T12:30:00.000Z",
                records: [{ date: "2026-07-18", source: "Garmin", value: 8_001 }],
                status: "available",
                unit: "count",
              },
              "device-sync-status.v0": { status: "not_granted" },
              "workouts.v0": {
                calendarClosedThroughDate: "2026-07-18",
                days: {
                  "2026-07-18": [{
                    kindIndex: 0,
                    minutes: 45,
                    source: "Garmin",
                    startLocalMs: 23_400_000,
                  }],
                },
                kinds: ["running"],
                grantedAt: "2026-07-31T12:31:00.000Z",
                status: "available",
                timeSemantics: "canonical-event-zone-or-vault-zone.v0",
              },
            },
          },
          {
            currentTurnHandles: ["member-b@example.test"],
            displayName: "Alex",
            participantId: "participant_b",
            projections: {
              "steps-days.v0": {
                grantedAt: "2026-07-31T12:32:00.000Z",
                status: "pending",
              },
              "device-sync-status.v0": {
                grantedAt: "2026-07-31T12:33:00.000Z",
                records: [{ observedAt: "2026-07-18T00:00:00.000Z", sources: [] }],
                status: "available",
              },
              "workouts.v0": { status: "not_granted" },
            },
          },
        ],
        status: "ok",
      },
    });
    for (const envelopeField of ["recordKey", "occurredAt", "metricKey", '"data"']) {
      expect(toolText.text).not.toContain(envelopeField);
    }
  });

  it("passes every tagged sleep source through the model boundary", async () => {
    const groupSharedReadRequest = vi.fn(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_internal_sleep_sources",
        participantId: "participant_sleep_sources",
        projections: [{
          dataStatus: "available" as const,
          grantStatus: "granted" as const,
          projectionScope: {
            projectionKind: "deep-sleep-sources-days.v1" as const,
          },
          projectionScopeKey: "deep-sleep-sources-days.v1",
          records: [
            {
              data: {
                date: "2026-07-17",
                metricKey: "deep-sleep-minutes",
                unit: "minutes",
                value: 55,
              },
              occurredAt: "2026-07-17T00:00:00.000Z",
              recordKey: "2026-07-17",
            },
            {
              data: {
                date: "2026-07-18",
                metricKey: "deep-sleep-minutes",
                recordedAt: "2026-07-18T06:58:00.000Z",
                unit: "minutes",
                value: 64,
              },
              occurredAt: "2026-07-18T00:00:00.000Z",
              recordKey: "2026-07-18.fitbit",
              source: { label: "fitbit", source: "fitbit" },
            },
            {
              data: {
                date: "2026-07-18",
                metricKey: "deep-sleep-minutes",
                recordedAt: "2026-07-18T07:01:00.000Z",
                unit: "minutes",
                value: 88,
              },
              occurredAt: "2026-07-18T00:00:00.000Z",
              recordKey: "2026-07-18.garmin",
              source: { label: "Garmin", source: "garmin" },
            },
            {
              data: {
                date: "2026-07-18",
                metricKey: "deep-sleep-minutes",
                recordedAt: null,
                unit: "minutes",
                value: 112,
              },
              occurredAt: "2026-07-18T00:00:00.000Z",
              recordKey: "2026-07-18.oura",
              source: { label: "Oura", source: "oura" },
            },
          ],
        }],
      }],
      requestedProjectionScopeKeys: ["deep-sleep-sources-days.v1"],
      status: "ok" as const,
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "deep-sleep-sources-days.v1" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const payload = readGroupToolPayload(result);
    expect(payload).toMatchObject({
      action: "read_shared",
      result: {
        members: [{
          participantId: "participant_sleep_sources",
          projections: {
            "deep-sleep-sources-days.v1": {
              records: [
                { date: "2026-07-17", value: 55 },
                {
                  date: "2026-07-18",
                  recordedAt: "2026-07-18T06:58:00.000Z",
                  source: "fitbit",
                  value: 64,
                },
                {
                  date: "2026-07-18",
                  recordedAt: "2026-07-18T07:01:00.000Z",
                  source: "Garmin",
                  value: 88,
                },
                { date: "2026-07-18", recordedAt: null, source: "Oura", value: 112 },
              ],
              status: "available",
              unit: "minutes",
            },
          },
        }],
        status: "ok",
      },
    });
    expect(JSON.stringify(payload)).not.toContain("member_internal_sleep_sources");
  });

  it("keeps the escaped maximum heart-rate-zone source set within the model boundary", async () => {
    const records = maximumEscapedHeartRateZoneRecords();
    const groupSharedReadRequest = vi.fn(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_internal_heart_rate_zones",
        participantId: "participant_heart_rate_zones",
        projections: [{
          dataStatus: "available" as const,
          grantedAt: "2026-07-25T12:00:00.000Z",
          grantStatus: "granted" as const,
          projectionScope: {
            projectionKind: "heart-rate-zones-days.v0" as const,
          },
          projectionScopeKey: "heart-rate-zones-days.v0",
          records,
        }],
      }],
      requestedProjectionScopeKeys: ["heart-rate-zones-days.v0"],
      status: "ok" as const,
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "heart-rate-zones-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });
    const payload = readGroupToolPayload(result);
    expect(payload).toMatchObject({
      result: {
        members: [{
          projections: {
            "heart-rate-zones-days.v0": {
              records: expect.any(Array),
              status: "available",
            },
          },
        }],
        status: "ok",
      },
    });
    const modelText = JSON.stringify(payload);
    // Each of the 56 records names its source by label alone: no two of these
    // sources share a label.
    expect(modelText.match(/"source":/gu)).toHaveLength(56);
    expect(modelText).not.toContain('"sourceKey"');
    expect(modelText).not.toContain('"recordKey"');
    expect(modelText.match(/"zone":/gu)).toHaveLength(
      56 * HOSTED_VAULT_SHARE_HEART_RATE_ZONES_MAX_PER_DAY,
    );
    expect(modelText).not.toContain("omittedParticipantIds");
    expect(modelText).not.toContain("sourceRevision");
    expect(modelText.length).toBeGreaterThan(200 * 1024);
    expect(modelText.length).toBeLessThanOrEqual(
      ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_RESULT_CODE_UNITS,
    );
  });

  it("passes bounded workout arrays through the model-facing boundary", async () => {
    const groupSharedReadRequest = vi.fn(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_internal_timing",
        participantId: "participant_timing",
        projections: [{
          dataStatus: "available" as const,
          grantStatus: "granted" as const,
          projectionScope: {
            projectionKind: "workouts.v0" as const,
          },
          projectionScopeKey: "workouts.v0",
          records: [{
            data: {
              calendarClosedThroughDate: "2026-07-17",
              date: "2026-07-18",
              timeSemantics: "canonical-event-zone-or-vault-zone.v0" as const,
              workouts: [{
                kind: "running",
                minutes: 45,
                source: { label: "Garmin", source: "garmin" },
                startLocalMs: 64_800_001,
              }],
            },
            occurredAt: "2026-07-18T00:00:00.000Z",
            recordKey: "2026-07-18",
          }],
        }],
      }],
      requestedProjectionScopeKeys: ["workouts.v0"],
      status: "ok" as const,
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "workouts.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const payload = readGroupToolPayload(result);
    expect(JSON.stringify(payload)).not.toContain("member_internal_timing");
    expect(payload).toMatchObject({
      action: "read_shared",
      result: {
        members: [{
          participantId: "participant_timing",
          // Projections are keyed by scope, so each one no longer restates it.
          projections: {
            "workouts.v0": {
              calendarClosedThroughDate: "2026-07-17",
              // Days are keyed by their ISO date, and the one required semantics
              // literal is stated once for the projection, not per record.
              days: {
                "2026-07-18": [{
                  kindIndex: 0,
                  minutes: 45,
                  source: "Garmin",
                  startLocalMs: 64_800_001,
                }],
              },
              kinds: ["running"],
              status: "available",
              timeSemantics: "canonical-event-zone-or-vault-zone.v0",
            },
          },
        }],
      },
    });
    expect(JSON.stringify(payload)).not.toMatch(
      /absoluteTimestamp|heartRate|location|provider|route|timeZone/u,
    );

    // One read returns members x scopes x days, so the shared budget must not be
    // spent restating each day's own date or a projection-level constant.
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("2026-07-18T00:00:00.000Z");
    expect(serialized).not.toContain('"recordKey"');
    expect(serialized).not.toContain('"records"');
    expect(serialized.match(/2026-07-18/gu)).toHaveLength(1);
    expect(serialized.match(/canonical-event-zone-or-vault-zone\.v0/gu))
      .toHaveLength(1);
  });

  it("keeps thirteen workouts from each of eight sources in ordinary group reads", async () => {
    const records = maximumSourceTaggedWorkoutRecords();
    const groupSharedReadRequest = vi.fn(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_internal_maximum_workouts",
        participantId: "participant_maximum_workouts",
        projections: [{
          dataStatus: "available" as const,
          grantedAt: "2026-07-18T12:00:00.000Z",
          grantStatus: "granted" as const,
          projectionScope: { projectionKind: "workouts.v0" as const },
          projectionScopeKey: "workouts.v0",
          records,
        }],
      }],
      requestedProjectionScopeKeys: ["workouts.v0"],
      status: "ok" as const,
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "workouts.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const projection = readFirstProjection(readGroupToolPayload(result));
    const workouts = projection.days?.["2026-07-18"];
    expect(workouts).toHaveLength(
      HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES
        * HOSTED_VAULT_SHARE_WORKOUTS_MAX_PER_DAY,
    );
    const serialized = JSON.stringify(workouts);
    for (
      let sourceIndex = 0;
      sourceIndex < HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES;
      sourceIndex += 1
    ) {
      expect(serialized.match(new RegExp(
        `"source":"source-${sourceIndex}"`,
        "gu",
      ))).toHaveLength(HOSTED_VAULT_SHARE_WORKOUTS_MAX_PER_DAY);
    }
    expect(serialized).not.toContain("member_internal_maximum_workouts");
  });

  it("keeps every workouts day value an array and hoists its completion watermark", async () => {
    const groupSharedReadRequest = vi.fn(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_internal_provisional",
        participantId: "participant_provisional",
        projections: [{
          dataStatus: "available" as const,
          grantStatus: "granted" as const,
          projectionScope: { projectionKind: "workouts.v0" as const },
          projectionScopeKey: "workouts.v0",
          records: [
            {
              data: {
                calendarClosedThroughDate: "2026-07-24",
                date: "2026-07-24",
                timeSemantics: "canonical-event-zone-or-vault-zone.v0" as const,
                workouts: [],
              },
              occurredAt: "2026-07-24T00:00:00.000Z",
              recordKey: "2026-07-24",
            },
            {
              data: {
                calendarClosedThroughDate: "2026-07-24",
                date: "2026-07-25",
                timeSemantics: "canonical-event-zone-or-vault-zone.v0" as const,
                workouts: [{ kind: "running", minutes: 30, startLocalMs: 68_400_000 }],
              },
              occurredAt: "2026-07-25T00:00:00.000Z",
              recordKey: "2026-07-25",
            },
          ],
        }],
      }],
      requestedProjectionScopeKeys: ["workouts.v0"],
      status: "ok" as const,
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "workouts.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const projection = readFirstProjection(readGroupToolPayload(result));
    // A settled empty day and an open day must have the SAME value shape, or the
    // referee's days[date].some(...) breaks on exactly the pending case.
    const days = projection.days;
    expect(Object.values(days ?? {}).every(Array.isArray)).toBe(true);
    expect(days).toEqual({
      "2026-07-24": [],
      "2026-07-25": [{ kindIndex: 0, minutes: 30, startLocalMs: 68_400_000 }],
    });
    expect(projection.kinds).toEqual(["running"]);
    expect(projection.calendarClosedThroughDate).toBe("2026-07-24");
  });

  it("preserves non-workout records while normalizing their projection envelope", async () => {
    const groupSharedReadRequest = vi.fn(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_internal_mixed",
        participantId: "participant_mixed",
        projections: [{
          dataStatus: "available" as const,
          grantStatus: "granted" as const,
          projectionScope: {
            projectionKind: "activity-days.v0" as const,
          },
          projectionScopeKey: "activity-days.v0",
          records: [
            {
              data: {
                date: "2026-07-18",
                metricKey: "activity-minutes",
                metricSemantics: "broad-movement" as const,
                unit: "minutes",
                value: 30,
              },
              occurredAt: "2026-07-18T00:00:00.000Z",
              recordKey: "2026-07-18",
            },
            {
              data: {
                date: "2026-07-17",
                metricKey: "activity-minutes",
                unit: "minutes",
                value: 45,
              },
              occurredAt: "2026-07-17T00:00:00.000Z",
              recordKey: "2026-07-17",
            },
          ],
        }],
      }],
      requestedProjectionScopeKeys: ["activity-days.v0"],
      status: "ok" as const,
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "activity-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const payload = readGroupToolPayload(result);
    const projection = readFirstProjection(payload);
    // The model envelope is keyed and three-state. Each record keeps every data
    // field except the scope-fixed metricKey, and the shared unit moves up.
    expect(projection).toEqual({
      status: "available",
      records: [
        { date: "2026-07-18", metricSemantics: "broad-movement", value: 30 },
        { date: "2026-07-17", value: 45 },
      ],
      unit: "minutes",
    });
  });

  it("keeps every fact the model reads when it compacts shared records", async () => {
    const appleHealthKit = { label: "Apple Health", source: "apple-health-kit" };
    const appleHealth = { label: "Apple Health", source: "apple-health" };
    const sleepSources = [
      {
        ...appleHealthKit,
        recordedAt: "2026-07-18T07:00:00.000Z",
        selected: true as const,
        unit: "minutes",
        value: 70,
      },
      { label: "Garmin", recordedAt: null, source: "garmin", unit: "minutes", value: 95 },
    ];
    const response = {
      freshness: {
        checkedAt: "2026-07-19T13:00:00.000Z",
        refreshStatus: "requested" as const,
      },
      members: [{
        companionLastContactAt: null,
        currentTurnHandles: [],
        displayName: "Alex",
        memberId: "member_internal_kept_fields",
        participantId: "participant_kept_fields",
        projections: [
          {
            dataStatus: "available" as const,
            grantedAt: "2026-07-01T12:00:00.000Z",
            grantStatus: "granted" as const,
            projectionScope: { projectionKind: "steps-days.v0" as const },
            projectionScopeKey: "steps-days.v0",
            records: [
              {
                data: { date: "2026-07-18", metricKey: "steps", unit: "count", value: 8_000 },
                occurredAt: "2026-07-18T00:00:00.000Z",
                recordKey: "2026-07-18.apple-health-kit",
                source: appleHealthKit,
              },
              {
                data: { date: "2026-07-18", metricKey: "steps", unit: "steps", value: 8_100 },
                occurredAt: "2026-07-18T00:00:00.000Z",
                recordKey: "2026-07-18.apple-health",
                source: appleHealth,
              },
            ],
          },
          {
            dataStatus: "available" as const,
            grantedAt: "2026-07-01T12:00:00.000Z",
            grantStatus: "granted" as const,
            projectionScope: { projectionKind: "deep-sleep-sources-days.v1" as const },
            projectionScopeKey: "deep-sleep-sources-days.v1",
            records: [{
              data: {
                date: "2026-07-18",
                metricKey: "deep-sleep-minutes",
                projectedAt: "2026-07-18T08:00:00.000Z",
                provisional: true as const,
                sleepState: "confirmed" as const,
                sleepType: "main_sleep" as const,
                sources: sleepSources,
                sourcesDisagree: true,
                unit: "minutes",
                value: 70,
              },
              occurredAt: "2026-07-18T00:00:00.000Z",
              recordKey: "2026-07-18",
            }],
          },
        ],
      }],
      requestedProjectionScopeKeys: ["steps-days.v0", "deep-sleep-sources-days.v1"],
      status: "ok" as const,
    };
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      freshness: [{ date: "2026-07-19", projectionScopeKey: "steps-days.v0" }],
      projectionScopes: [
        { projectionKind: "steps-days.v0" },
        { projectionKind: "deep-sleep-sources-days.v1" },
      ],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest: vi.fn(async () => response),
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    // Two keys share the Apple Health label, so each keeps its provider key;
    // their units differ, so each record keeps its own. A null companion time
    // is left out like an absent one, and the sleep-stage evidence is intact.
    expect(readGroupToolPayload(result)).toEqual({
      action: "read_shared",
      result: {
        freshness: response.freshness,
        members: [{
          displayName: "Alex",
          participantId: "participant_kept_fields",
          projections: {
            "steps-days.v0": {
              grantedAt: "2026-07-01T12:00:00.000Z",
              records: [
                {
                  date: "2026-07-18",
                  source: "Apple Health",
                  sourceKey: "apple-health-kit",
                  unit: "count",
                  value: 8_000,
                },
                {
                  date: "2026-07-18",
                  source: "Apple Health",
                  sourceKey: "apple-health",
                  unit: "steps",
                  value: 8_100,
                },
              ],
              reportingGaps: [
                {
                  date: "2026-07-19",
                  reportingHistory: "recent_reporting",
                  source: "Apple Health",
                  sourceKey: "apple-health-kit",
                },
                {
                  date: "2026-07-19",
                  reportingHistory: "recent_reporting",
                  source: "Apple Health",
                  sourceKey: "apple-health",
                },
              ],
              status: "available",
            },
            "deep-sleep-sources-days.v1": {
              grantedAt: "2026-07-01T12:00:00.000Z",
              records: [{
                date: "2026-07-18",
                projectedAt: "2026-07-18T08:00:00.000Z",
                provisional: true,
                sleepState: "confirmed",
                sleepType: "main_sleep",
                sources: sleepSources,
                sourcesDisagree: true,
                value: 70,
              }],
              status: "available",
              unit: "minutes",
            },
          },
        }],
        requestedProjectionScopeKeys: ["steps-days.v0", "deep-sleep-sources-days.v1"],
        status: "ok",
      },
    });
  });

  it("states a history page's date coverage as a count", async () => {
    const dates = ["2026-07-16", "2026-07-17", "2026-07-18"];
    const response = {
      dateCoverage: {
        availableDates: dates,
        nextFromDate: "2026-07-19",
        requestedFromDate: "2026-07-01",
        requestedThroughDate: "2026-07-25",
        returnedFromDate: "2026-07-01",
        returnedThroughDate: "2026-07-18",
      },
      members: [{
        currentTurnHandles: [],
        displayName: "Alex",
        memberId: "member_internal_history",
        participantId: "participant_history",
        projections: [{
          dataStatus: "available" as const,
          grantedAt: "2026-07-01T12:00:00.000Z",
          grantStatus: "granted" as const,
          projectionScope: { projectionKind: "steps-days.v0" as const },
          projectionScopeKey: "steps-days.v0",
          records: dates.map((date) => ({
            data: { date, metricKey: "steps", unit: "count", value: 9_000 },
            occurredAt: `${date}T00:00:00.000Z`,
            recordKey: `${date}.garmin`,
            source: { label: "Garmin", source: "garmin" },
          })),
        }],
      }],
      requestedProjectionScopeKeys: ["steps-days.v0"],
      status: "ok" as const,
    };
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      history: { fromDate: "2026-07-01", throughDate: "2026-07-25" },
      participantId: "participant_history",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest: vi.fn(async () => response),
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(readGroupToolPayload(result)).toMatchObject({
      result: {
        dateCoverage: {
          availableDateCount: 3,
          nextFromDate: "2026-07-19",
          requestedFromDate: "2026-07-01",
          requestedThroughDate: "2026-07-25",
          returnedFromDate: "2026-07-01",
          returnedThroughDate: "2026-07-18",
        },
        members: [{
          projections: {
            "steps-days.v0": {
              records: dates.map((date) => ({ date, source: "Garmin", value: 9_000 })),
              unit: "count",
            },
          },
        }],
      },
    });
    expect(JSON.stringify(readGroupToolPayload(result)))
      .not.toContain("availableDates");
  });

  it("strips group metadata from access results and member ids from summaries", async () => {
    const group = {
      displayName: "Challenge group",
      id: "group_challenge",
      kind: "friends",
      memberCount: 2,
      members: [
        {
          disclosureGrants: [],
          grantedVaultShareProjectionKinds: [],
          grantedVaultShareProjectionScopes: [],
          handle: null,
          memberId: "global_member_id",
          role: "owner",
          trustedOnlyMemberField: "summary_member_internal",
        },
        {
          disclosureGrants: [],
          grantedVaultShareProjectionKinds: [],
          grantedVaultShareProjectionScopes: [],
          handle: "+15551110003",
          memberId: "legacy_global_member_id",
          role: "member",
        },
      ],
      requestedVaultShareProjectionKinds: [],
      requestedVaultShareProjectionScopes: [],
      status: "active",
      trustedOnlyGroupField: "summary_group_internal",
    };
    const groupRequest = vi.fn<GroupToolRequest>(async (request) => {
      if (request.action === "create_join_link") {
        return {
          action: request.action,
          result: { group, joinUrl: "https://example.test/join/code", status: "ok" },
        };
      }
      if (request.action === "update_display_name") {
        return {
          action: request.action,
          result: { group, status: "ok" },
        };
      }
      if (request.action === "post_join_offer") {
        return {
          action: request.action,
          result: { group, joinUrl: "https://example.test/join/code", status: "sent" },
        };
      }
      throw new Error(`Unexpected group action ${request.action}.`);
    });
    // A rename returns only its status: the summary it echoed was never news.
    const modelRequests = [
      { args: { action: "offer_access", standaloneLink: true } },
      {
        args: { action: "update_display_name", displayName: "Challenge group" },
        payload: { action: "update_display_name", result: { status: "ok" } },
      },
      {
        args: {
          action: "offer_access",
          projectionScopes: [{ projectionKind: "steps-days.v0" }],
        },
      },
    ];

    for (const modelRequest of modelRequests) {
      const request = readMurphDynamicToolRequest(groupToolCall(modelRequest.args));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group mutation request.");
      }
      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({ groupRequest }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot: null,
      });
      const resultText = result.rpcResult.contentItems[0];
      if (!resultText || resultText.type !== "inputText") {
        throw new Error("Expected group mutation text payload.");
      }
      expect(resultText.text).not.toContain("global_member_id");
      expect(resultText.text).not.toContain("legacy_global_member_id");
      expect(resultText.text).not.toContain("memberId");
      expect(resultText.text).not.toContain("+15551110003");
      expect(resultText.text).not.toContain("handle");
      expect(resultText.text).not.toContain("summary_group_internal");
      expect(resultText.text).not.toContain("summary_member_internal");
      expect(resultText.text).not.toContain("group_challenge");
      if (modelRequest.payload) {
        expect(JSON.parse(resultText.text)).toEqual(modelRequest.payload);
      }
    }
  });

  it("names omitted members instead of failing an oversized shared read", async () => {
    const oversizedMemberCount = 200;
    const dates = [
      "2026-07-24",
      "2026-07-23",
      "2026-07-22",
      "2026-07-21",
      "2026-07-20",
      "2026-07-19",
      "2026-07-18",
    ];
    const workoutKinds = Array.from({ length: 13 }, (_unused, index) =>
      `activity-${String(index).padStart(2, "0")}-${"x".repeat(65)}`
    );
    // This uses the production member, day, workout-count, and activity-kind
    // bounds. A dense but valid roster must not cost everyone their standings,
    // while capacity-omitted members must remain explicitly current.
    const groupSharedReadRequest = vi.fn<GroupSharedReadRequest>(async () => ({
      members: Array.from({ length: oversizedMemberCount }, (_unused, index) => ({
        currentTurnHandles: [],
        displayName: `Member ${index}`,
        memberId: `member_oversized_${index}`,
        participantId: `participant_oversized_${index}`,
        projections: [{
          dataStatus: "available" as const,
          grantStatus: "granted" as const,
          projectionScope: { projectionKind: "workouts.v0" as const },
          projectionScopeKey: "workouts.v0",
          records: dates.map((date) => ({
            data: {
              calendarClosedThroughDate: "2026-07-24",
              date,
              timeSemantics:
                "canonical-event-zone-or-vault-zone.v0" as const,
              workouts: workoutKinds.map((kind, workoutIndex) => ({
                kind,
                minutes: 1_440 - workoutIndex,
                startLocalMs: 86_399_999 - workoutIndex,
              })),
            },
            occurredAt: `${date}T00:00:00.000Z`,
            recordKey: date,
          })),
        }],
      })),
      requestedProjectionScopeKeys: ["workouts.v0"],
      status: "ok",
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      projectionScopes: [{ projectionKind: "workouts.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const payload = JSON.parse(JSON.stringify(readGroupToolPayload(result)));
    expect(payload.result.status).toBe("partial");
    // Whole members only: whoever remains is complete.
    expect(payload.result.members.length).toBeGreaterThan(0);
    expect(payload.result.members.length).toBeLessThan(oversizedMemberCount);
    for (const member of payload.result.members) {
      expect(Object.keys(member.projections)).toEqual(["workouts.v0"]);
      expect(member.projections["workouts.v0"].days)
        .toHaveProperty("2026-07-24");
    }
    expect(payload.result.omittedParticipantIds.length)
      .toBe(oversizedMemberCount - payload.result.members.length);
    for (const omitted of payload.result.omittedParticipantIds) {
      expect(omitted).toMatch(/^participant_oversized_\d+$/u);
    }
    expect(JSON.stringify(payload).length).toBeLessThanOrEqual(
      ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_RESULT_CODE_UNITS,
    );
  });

  it("parses one bounded group ask with an exact listed membership ID", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "ask",
      membershipId: "  membership_morning_movers  ",
      question: "  What exercises are assigned today?  ",
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "ask",
        membershipId: "membership_morning_movers",
        question: "What exercises are assigned today?",
      },
    });

    const hiddenAuthorityFields = [
      "memberId",
      "groupId",
      "runtimeMemberId",
      "originAssistantInputId",
      "acceptedInputIds",
      "requestId",
      "mailboxItemId",
      "inboundMailboxItemIds",
      "sessionId",
      "conversationId",
      "recipientKey",
      "callback",
      "callbackUrl",
      "route",
      "routeId",
      "authority",
    ] as const;
    for (const field of hiddenAuthorityFields) {
      expect(readMurphDynamicToolRequest(groupToolCall({
        action: "ask",
        membershipId: "membership_morning_movers",
        [field]: "model-supplied",
        question: "What exercises are assigned today?",
      }))?.kind).toBe("invalid-tool-arguments");
    }
  });

  it("parses one bounded context handoff with an exact listed membership ID", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "handoff",
      context: "  The member set a personal record today.  ",
      membershipId: "  membership_lifting_club  ",
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "handoff",
        context: "The member set a personal record today.",
        membershipId: "membership_lifting_club",
      },
    });

    for (const field of [
      "memberId",
      "runtimeMemberId",
      "originAssistantInputId",
      "requestId",
      "route",
      "authority",
      "deliveryIdempotencyKey",
    ] as const) {
      expect(readMurphDynamicToolRequest(groupToolCall({
        action: "handoff",
        context: "A bounded fact.",
        membershipId: "membership_lifting_club",
        [field]: "model-supplied",
      }))?.kind).toBe("invalid-tool-arguments");
    }
  });

  it("enforces context handoff bounds in Unicode code points", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "handoff",
      context: "🏋️".repeat(
        HOSTED_RUNTIME_GROUP_CONTEXT_HANDOFF_MAX_CODE_POINTS / 2,
      ),
      membershipId: "membership_lifting_club",
    }))?.kind).toBe("group");

    for (const invalid of [
      { action: "handoff", context: " ", membershipId: "membership_lifting_club" },
      {
        action: "handoff",
        context: "x".repeat(
          HOSTED_RUNTIME_GROUP_CONTEXT_HANDOFF_MAX_CODE_POINTS + 1,
        ),
        membershipId: "membership_lifting_club",
      },
      {
        action: "handoff",
        context: "A bounded fact.",
        membershipId: "x".repeat(
          HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_MAX_CODE_POINTS + 1,
        ),
      },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall(invalid))?.kind)
        .toBe("invalid-tool-arguments");
    }
  });

  it("injects the latest fresh direct input as hidden handoff authority", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "handoff",
      context: "The member set a personal record today.",
      membershipId: "membership_lifting_club",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "handoff",
      result: { status: "accepted", targetLabel: "Lifting Club" },
    }));
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [
            EARLIER_ASSISTANT_INPUT_ID,
            FRESH_ASSISTANT_INPUT_ID,
          ],
          conversationId: "conversation_private",
          conversationScope: "direct",
          inboundMailboxItemIds: ["mailbox_private"],
          originSessionId: "session_private",
          recipientKey: "recipient_private",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual({
      action: "handoff",
      result: { status: "queued", targetLabel: "Lifting Club" },
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "handoff",
      context: "The member set a personal record today.",
      membershipId: "membership_lifting_club",
      originAssistantInputId: FRESH_ASSISTANT_INPUT_ID,
    });
  });

  describe.each(["ask", "handoff"] as const)("%s direct authority", (action) => {
    it.each([
      ["missing", () => null],
      ["empty direct", () => ({
        acceptedInputIds: [],
        conversationId: "conversation_private",
        conversationScope: "direct" as const,
        inboundMailboxItemIds: [],
        originSessionId: "session_private",
        recipientKey: "recipient_private",
      })],
      [
        "group",
        () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group" as const,
          inboundMailboxItemIds: ["mailbox_group"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
      ],
    ])("rejects %s authority before the hosted request", async (
      _case,
      currentUserActionScope,
    ) => {
      const request = readMurphDynamicToolRequest(groupToolCall({
        action,
        ...(action === "handoff"
          ? { context: "A bounded fact." }
          : { question: "Which day is planned?" }),
        membershipId: "membership_lifting_club",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }
      const groupRequest = vi.fn<GroupToolRequest>();

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope,
          groupRequest,
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot: null,
      });

      expect(result.rpcResult.success).toBe(false);
      expect(groupRequest).not.toHaveBeenCalled();
      expect(result.rpcResult.contentItems).toEqual([{
        type: "inputText",
        text: _case === "empty direct"
          ? `group ${action} requires fresh user-sourced input for this turn`
          : `group ${action} requires a fresh user request in a personal direct conversation`,
      }]);
    });
  });

  it("enforces group ask bounds in Unicode code points", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "ask",
      membershipId: "membership_morning_movers",
      question: "🏋️".repeat(
        HOSTED_EXECUTION_ASSISTANT_ASK_QUESTION_MAX_CODE_POINTS / 2,
      ),
    }))?.kind).toBe("group");

    for (const invalid of [
      { action: "ask", membershipId: "membership_morning_movers", question: " " },
      {
        action: "ask",
        question: "x".repeat(
          HOSTED_EXECUTION_ASSISTANT_ASK_QUESTION_MAX_CODE_POINTS + 1,
        ),
        membershipId: "membership_morning_movers",
      },
      {
        action: "ask",
        membershipId: "x".repeat(
          HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_MAX_CODE_POINTS + 1,
        ),
        question: "What exercises are assigned today?",
      },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall(invalid))?.kind)
        .toBe("invalid-tool-arguments");
    }
  });

  it("injects the latest fresh direct input as hidden group ask authority", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "ask",
      membershipId: "membership_morning_movers",
      question: "What exercises are assigned today?",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "ask",
      result: { status: "accepted", targetLabel: "Morning Movers" },
    }));
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [
            EARLIER_ASSISTANT_INPUT_ID,
            FRESH_ASSISTANT_INPUT_ID,
          ],
          conversationId: "conversation_private",
          conversationScope: "direct",
          inboundMailboxItemIds: ["mailbox_private"],
          originSessionId: "session_private",
          recipientKey: "recipient_private",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual({
      action: "ask",
      result: { status: "queued", targetLabel: "Morning Movers" },
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "ask",
      membershipId: "membership_morning_movers",
      originAssistantInputId: FRESH_ASSISTANT_INPUT_ID,
      originSessionId: "session_private",
      question: "What exercises are assigned today?",
    });
  });

  it("returns only safe group ask failure diagnostics", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "ask",
      membershipId: "membership_morning_movers",
      question: "What exercises are assigned today?",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const requestId = `aask_req_${"b".repeat(64)}`;
    const groupRequest = vi.fn<GroupToolRequest>(async () => {
      throw Object.assign(
        new Error("Private upstream detail must stay hidden."),
        {
          code: "P2010",
          requestId,
          statusCode: 500,
        },
      );
    });

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_private",
          conversationScope: "direct",
          inboundMailboxItemIds: ["mailbox_private"],
          originSessionId: "session_private",
          recipientKey: "recipient_private",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(readGroupToolPayload(result)).toEqual({
      errorCode: "P2010",
      message: "group tool request failed",
      requestId,
      status: "request_failed",
      statusCode: 500,
    });
    expect(JSON.stringify(result)).not.toContain("Private upstream detail");
  });

  it("falls back to a generic group ask failure for malformed diagnostics", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "ask",
      membershipId: "membership_morning_movers",
      question: "What exercises are assigned today?",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>(async () => {
      throw Object.assign(
        new Error("Private upstream detail must stay hidden."),
        {
          code: "provider_error_with_private_detail",
          requestId: "aask_req_not-a-valid-correlation-id",
          statusCode: 700,
        },
      );
    });

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_private",
          conversationScope: "direct",
          inboundMailboxItemIds: ["mailbox_private"],
          originSessionId: "session_private",
          recipientKey: "recipient_private",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(result.rpcResult.contentItems).toEqual([
      { type: "inputText", text: "group tool request failed" },
    ]);
    expect(JSON.stringify(result)).not.toContain("Private upstream detail");
    expect(JSON.stringify(result)).not.toContain("provider_error");
    expect(JSON.stringify(result)).not.toContain("not-a-valid-correlation-id");
  });

  it.each([
    {
      errorFields: {
        code: "HOSTED_GROUP_TOOL_RESPONSE_SCHEMA_INVALID",
        name: "HostedGroupToolResponseSchemaError",
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "response_schema_invalid",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "invalid_result",
          diagnosticRole: "classification",
        },
        errorCode: "HOSTED_GROUP_TOOL_RESPONSE_SCHEMA_INVALID",
        issueKind: "schema_rejection",
        operation: "read_usage",
        phase: "tool_result_parse",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        code: "PRIVATE_WEB_ERROR",
        retryable: true,
        statusCode: 503,
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "http_5xx",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "unavailable",
          diagnosticRole: "classification",
          retryable: true,
          statusClass: "5xx",
        },
        errorCode: "HOSTED_GROUP_TOOL_HTTP_5XX",
        issueKind: "tool_error",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        code: "PRIVATE_RATE_LIMIT_DETAIL",
        retryable: false,
        status: 429,
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "http_4xx",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "rate_limited",
          diagnosticRole: "classification",
          retryable: false,
          statusClass: "4xx",
        },
        errorCode: "HOSTED_GROUP_TOOL_HTTP_4XX",
        issueKind: "tool_error",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        code: "PRIVATE_TIMEOUT_DETAIL",
        hostedRuntimeFetchCauseKind: "timeout",
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "timeout",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "unknown",
          diagnosticRole: "classification",
        },
        errorCode: "HOSTED_GROUP_TOOL_TIMEOUT",
        issueKind: "timeout",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        code: "PRIVATE_NETWORK_DETAIL",
        hostedRuntimeFetchCauseKind: "network",
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "transport",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "unknown",
          diagnosticRole: "classification",
        },
        errorCode: "HOSTED_GROUP_TOOL_TRANSPORT_FAILED",
        issueKind: "tool_error",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        hostedRuntimeFetchCallerSignalAborted: true,
        hostedRuntimeFetchCauseKind: "abort",
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "transport",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "unknown",
          diagnosticRole: "classification",
        },
        errorCode: "HOSTED_GROUP_TOOL_TRANSPORT_FAILED",
        issueKind: "tool_error",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        name: "AbortError",
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "transport",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "unknown",
          diagnosticRole: "classification",
        },
        errorCode: "HOSTED_GROUP_TOOL_TRANSPORT_FAILED",
        issueKind: "tool_error",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
    {
      errorFields: {
        code: "PRIVATE_UNKNOWN_DETAIL",
      },
      expectedIssue: {
        component: "assistant.group-tool",
        details: {
          action: "read_usage",
          failureCategory: "unknown",
          failureStage: "execution",
          failureReason: "handler_exception",
          errorCategory: "unknown",
          diagnosticRole: "classification",
        },
        errorCode: "HOSTED_GROUP_TOOL_FAILED",
        issueKind: "tool_error",
        operation: "read_usage",
        phase: "tool_call",
        severity: "warning",
        summary: "Hosted group tool request failed.",
      },
    },
  ])("records bounded group-tool failure metadata %#", async ({
    errorFields,
    expectedIssue,
  }) => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const privateDetail = "private upstream group-tool response";
    const groupRequest = vi.fn<GroupToolRequest>(async () => {
      throw Object.assign(new Error(privateDetail), errorFields);
    });

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult).toEqual({
      contentItems: [{ type: "inputText", text: "group tool request failed" }],
      success: false,
    });
    expect(result.runtimeIssueInputs).toEqual([expectedIssue]);
    expect(JSON.stringify(result)).not.toContain(privateDetail);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  });

  it("keeps returned caller cancellation out of group-specific failure classification", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const abortController = new AbortController();
    const privateDetail = "private caller cancellation reason";
    const groupRequest = vi.fn<GroupToolRequest>(async () => {
      abortController.abort(new DOMException(privateDetail, "AbortError"));
      throw abortController.signal.reason;
    });

    const result = await executeMurphDynamicToolRequest({
      abortSignal: abortController.signal,
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(result.runtimeIssueInputs).toEqual([{
      component: "assistant.codex-dynamic-tool",
      operation: "group",
      phase: "tool_call",
      issueKind: "tool_error",
      severity: "warning",
      errorCode: "ASSISTANT_DYNAMIC_TOOL_FAILED",
      summary: "Murph dynamic tool execution failed.",
      details: {
        requestKind: "group", failureStage: "execution",
        failureReason: "handler_exception", errorCategory: "unknown",
        diagnosticRole: "classification",
      },
    }]);
    expect(JSON.stringify(result)).not.toContain(privateDetail);
  });

  it("records a raw group-tool body deadline as a bounded timeout", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_usage",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const privateDetail = "private response body timeout reason";
    const groupRequest = vi.fn<GroupToolRequest>(async () => {
      throw new DOMException(privateDetail, "TimeoutError");
    });

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult).toEqual({
      contentItems: [{ type: "inputText", text: "group tool request failed" }],
      success: false,
    });
    expect(result.runtimeIssueInputs).toEqual([{
      component: "assistant.group-tool",
      details: {
        action: "read_usage",
        failureCategory: "timeout",
        failureStage: "execution", failureReason: "handler_exception",
        errorCategory: "unknown", diagnosticRole: "classification",
      },
      errorCode: "HOSTED_GROUP_TOOL_TIMEOUT",
      issueKind: "timeout",
      operation: "read_usage",
      phase: "tool_call",
      severity: "warning",
      summary: "Hosted group tool request failed.",
    }]);
    expect(JSON.stringify(result)).not.toContain(privateDetail);
  });

  it.each([
    ["INTERNAL_ERROR", 500, null],
    [
      "HOSTED_CLOUDFLARE_CALLBACK_UNAUTHORIZED",
      401,
      `aask_req_${"c".repeat(64)}`,
    ],
  ])(
    "does not expose non-Prisma group ask code %s",
    async (code, statusCode, requestId) => {
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "ask",
        membershipId: "membership_morning_movers",
        question: "What exercises are assigned today?",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }
      const groupRequest = vi.fn<GroupToolRequest>(async () => {
        throw Object.assign(new Error("Private upstream detail must stay hidden."), {
          code,
          requestId,
          statusCode,
        });
      });

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_private",
            conversationScope: "direct",
            inboundMailboxItemIds: ["mailbox_private"],
            originSessionId: "session_private",
            recipientKey: "recipient_private",
          }),
          groupRequest,
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot: null,
      });

      expect(result.rpcResult.success).toBe(false);
      expect(readGroupToolPayload(result)).toEqual({
        errorCode: null,
        message: "group tool request failed",
        requestId,
        status: "request_failed",
        statusCode,
      });
      expect(JSON.stringify(result)).not.toContain(code);
      expect(JSON.stringify(result)).not.toContain("Private upstream detail");
    },
  );

  it.each([
    ["missing", () => null],
    [
      "group",
      () => ({
        acceptedInputIds: ["assistant_input_group"],
        conversationId: "conversation_group",
        conversationScope: "group" as const,
        inboundMailboxItemIds: ["mailbox_group"],
        originSessionId: "session_group",
        recipientKey: "recipient_group",
      }),
    ],
  ])("does not admit a group ask with %s direct-user authority", async (
    _case,
    currentUserActionScope,
  ) => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "ask",
      membershipId: "membership_training_group",
      question: "What exercises are assigned today?",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>();

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope,
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("parses bounded disclosure actions without model-supplied authority", () => {
    const valid = [
      [{ action: "ask_member", grantId: " grant ", question: " Question? " },
        { action: "ask_member", grantId: "grant", question: "Question?" }],
      [{ action: "post_disclosure_request", permissionText: " Permission " },
        { action: "post_disclosure_request", permissionText: "Permission" }],
      [{ action: "revoke_disclosure_grant", grantId: " grant " },
        { action: "revoke_disclosure_grant", grantId: "grant" }],
    ] as const;
    for (const [input, expected] of valid) {
      expect(readMurphDynamicToolRequest(groupToolCall(input))).toMatchObject({
        kind: "group",
        request: expected,
      });
    }

    for (const invalid of [
      { action: "ask_member", grantId: "grant", memberId: "model", question: "Question?" },
      {
        action: "ask_member",
        grantId: "g".repeat(HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_MAX_CODE_POINTS + 1),
        question: "Question?",
      },
      { action: "post_disclosure_request", linqThread: "model", permissionText: "Permission" },
      {
        action: "post_disclosure_request",
        originAssistantInputId: "model",
        permissionText: "Permission",
      },
      { action: "post_disclosure_request", permissionText: "x".repeat(
        HOSTED_RUNTIME_GROUP_DISCLOSURE_PERMISSION_TEXT_MAX_CODE_POINTS + 1,
      ) },
      {
        action: "revoke_disclosure_grant",
        grantId: "g".repeat(HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_MAX_CODE_POINTS + 1),
      },
    ]) {
      expect(readMurphDynamicToolRequest(groupToolCall(invalid))?.kind)
        .toBe("invalid-tool-arguments");
    }
  });

  it("injects fresh group authority and rejects direct member asks", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "ask_member",
      grantId: "hdg_member_sleep",
      question: "How much sleep did they get last night?",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "ask_member",
      result: { status: "accepted" },
    }));
    const run = async (conversationScope: "direct" | "group") =>
      await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [EARLIER_ASSISTANT_INPUT_ID, FRESH_ASSISTANT_INPUT_ID],
            conversationId: `conversation_${conversationScope}`,
            conversationScope,
            inboundMailboxItemIds: ["mailbox_group"],
            originSessionId: "session_group",
            recipientKey: "recipient_group",
          }),
          groupRequest,
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot: null,
      });

    expect((await run("group")).rpcResult.success).toBe(true);
    expect(groupRequest).toHaveBeenCalledWith({
      action: "ask_member",
      grantId: "hdg_member_sleep",
      origin: {
        assistantInputId: FRESH_ASSISTANT_INPUT_ID,
        kind: "accepted_input",
        sessionId: "session_group",
      },
      question: "How much sleep did they get last night?",
    });
    groupRequest.mockClear();
    expect((await run("direct")).rpcResult.success).toBe(false);
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("gives ask_member the exact grantId that read_current returned", async () => {
    const permissionText = "Their weekly training plan";
    const groupRequest = vi.fn<GroupToolRequest>(async (request) => {
      if (request.action === "read_current") {
        return {
          action: "read_current",
          result: {
            disclosureGrantsTruncated: false,
            group: {
              displayName: "Challenge group",
              id: "group_challenge",
              kind: "friends",
              memberCount: 2,
              members: [
                {
                  disclosureGrants: [],
                  grantedVaultShareProjectionKinds: [],
                  grantedVaultShareProjectionScopes: [],
                  handle: "+15551110003",
                  memberId: "global_member_owner",
                  role: "owner",
                },
                {
                  disclosureGrants: [{ grantId: "hdg_server_issued", permissionText }],
                  grantedVaultShareProjectionKinds: [],
                  grantedVaultShareProjectionScopes: [],
                  handle: "+15551110004",
                  memberId: "global_member_granted",
                  role: "member",
                },
              ],
              requestedVaultShareProjectionKinds: [],
              requestedVaultShareProjectionScopes: [],
              status: "active",
            },
            nextDisclosureGrantCursor: null,
            status: "ok",
          },
        };
      }
      if (request.action === "ask_member") {
        return { action: "ask_member", result: { status: "accepted" } };
      }
      throw new Error(`Unexpected group action ${request.action}.`);
    });
    const hostedToolContext = createGroupHostedToolContext({
      currentUserActionScope: () => ({
        acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
        conversationId: "conversation_group",
        conversationScope: "group",
        inboundMailboxItemIds: ["mailbox_group"],
        originSessionId: "session_group",
        recipientKey: "recipient_group",
      }),
      groupRequest,
    });
    const execute = async (args: unknown) => {
      const request = readMurphDynamicToolRequest(groupToolCall(args));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }
      return await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext,
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot: null,
      });
    };

    const readText = JSON.stringify(
      readGroupToolPayload(await execute({ action: "read_current" })),
    );
    // The model sees the grant beside its permission, never whose it is.
    expect(readText).not.toContain("global_member");
    expect(readText).not.toContain("+1555111000");
    const members: { disclosureGrants?: { grantId: string; permissionText: string }[] }[] =
      JSON.parse(readText).result.group.members;
    const grants = members.flatMap((member) => member.disclosureGrants ?? []);
    expect(grants).toEqual([{ grantId: "hdg_server_issued", permissionText }]);

    const asked = await execute({
      action: "ask_member",
      grantId: grants[0]?.grantId,
      question: "What is on their plan this week?",
    });

    expect(asked.rpcResult.success).toBe(true);
    expect(groupRequest).toHaveBeenLastCalledWith({
      action: "ask_member",
      grantId: "hdg_server_issued",
      origin: {
        assistantInputId: FRESH_ASSISTANT_INPUT_ID,
        kind: "accepted_input",
        sessionId: "session_group",
      },
      question: "What is on their plan this week?",
    });
  });

  it("injects scheduled occurrence authority for an internal member ask", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "ask_member",
      grantId: "hdg_member_availability",
      question: "Which coarse call windows work over the next week?",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "ask_member",
      result: { status: "accepted" },
    }));
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentInvocationScope: () => ({
          conversationScope: null,
          origin: {
            automationId: "automation_call_circle",
            kind: "automation_occurrence",
            occurrenceAt: "2026-07-20T13:00:00.000Z",
          },
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(groupRequest).toHaveBeenCalledWith({
      action: "ask_member",
      grantId: "hdg_member_availability",
      origin: {
        automationId: "automation_call_circle",
        kind: "automation_occurrence",
        occurrenceAt: "2026-07-20T13:00:00.000Z",
      },
      question: "Which coarse call windows work over the next week?",
    });
  });

  it("keeps scheduled access offers on the existing bounded port", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "sleep-times.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>();
    const groupPermissionOfferRequest = vi.fn<GroupPermissionOfferRequest>(
      async () => ({
        action: "create_join_link",
        result: {
          group: null,
          status: "unavailable",
          unavailableReason: "permission_offer_unavailable",
        },
      }),
    );
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentInvocationScope: () => ({
          conversationScope: null,
          origin: {
            automationId: "automation_call_circle",
            kind: "automation_occurrence",
            occurrenceAt: "2026-07-20T13:00:00.000Z",
          },
        }),
        groupPermissionOfferRequest,
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(groupPermissionOfferRequest).toHaveBeenCalledWith({
      projectionScopes: [{ projectionKind: "sleep-times.v0" }],
    });
    expect(readGroupToolPayload(result)).toEqual({
      action: "offer_access",
      result: {
        status: "unavailable",
        unavailableReason: "permission_offer_unavailable",
      },
    });
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("rejects unrelated regular group mutations from scheduled invocations", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: "Not allowed from cron",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    const groupRequest = vi.fn<GroupToolRequest>();
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentInvocationScope: () => ({
          conversationScope: null,
          origin: {
            automationId: "automation_call_circle",
            kind: "automation_occurrence",
            occurrenceAt: "2026-07-20T13:00:00.000Z",
          },
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(false);
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("keeps posting group-only and revocation direct-only", async () => {
    const groupScope = () => ({
      acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
      conversationId: "conversation_group",
      conversationScope: "group" as const,
      inboundMailboxItemIds: ["mailbox_group"],
      originSessionId: "session_group",
      recipientKey: "recipient_group",
    });
    const directScope = () => ({
      acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
      conversationId: "conversation_private",
      conversationScope: "direct" as const,
      inboundMailboxItemIds: ["mailbox_private"],
      originSessionId: "session_private",
      recipientKey: "recipient_private",
    });
    const postRequest = readMurphDynamicToolRequest(groupToolCall({
      action: "post_disclosure_request",
      permissionText: "Sleep duration from the previous night.",
    }));
    const revokeRequest = readMurphDynamicToolRequest(groupToolCall({
      action: "revoke_disclosure_grant",
      grantId: "hdg_member_sleep",
    }));
    const revokeHealthRequest = readMurphDynamicToolRequest(groupToolCall({
      action: "revoke_health_sharing",
      membershipId: "membership_walkers",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (
      !postRequest || postRequest.kind !== "group"
      || !revokeRequest || revokeRequest.kind !== "group"
      || !revokeHealthRequest || revokeHealthRequest.kind !== "group"
    ) {
      throw new Error("Expected disclosure group requests.");
    }

    const groupRequest = vi.fn<GroupToolRequest>(async (request) => {
      if (request.action === "post_disclosure_request") {
        return { action: "post_disclosure_request", result: { status: "sent" } };
      }
      if (request.action === "revoke_health_sharing") {
        return { action: request.action, result: { status: "revoked" } };
      }
      return { action: "revoke_disclosure_grant", result: { status: "revoked" } };
    });
    const run = async (
      request: typeof postRequest | typeof revokeRequest,
      currentUserActionScope: typeof groupScope | typeof directScope,
      requestHandler: GroupToolRequest,
    ) => await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope,
        groupRequest: requestHandler,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });
    for (const [request, currentUserActionScope] of [
      [postRequest, groupScope],
      [revokeRequest, directScope],
      [revokeHealthRequest, directScope],
    ] as const) {
      const result = await run(request, currentUserActionScope, groupRequest);
      expect(result.rpcResult.success).toBe(true);
    }
    expect(groupRequest).toHaveBeenCalledWith({
      action: 'post_disclosure_request',
      originAssistantInputId: FRESH_ASSISTANT_INPUT_ID,
      permissionText: 'Sleep duration from the previous night.',
    })

    const rejectedGroupRequest = vi.fn<GroupToolRequest>();
    for (const [request, currentUserActionScope] of [
      [postRequest, directScope],
      [revokeRequest, groupScope],
      [revokeHealthRequest, groupScope],
    ] as const) {
      const result = await run(request, currentUserActionScope, rejectedGroupRequest);
      expect(result.rpcResult.success).toBe(false);
    }
    expect(rejectedGroupRequest).not.toHaveBeenCalled();
  });

  it("parses and executes an opaque private-membership leave", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "leave_membership",
      membershipId: "hgm_self_123",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    expect(request.request).toEqual({
      action: "leave_membership",
      membershipId: "hgm_self_123",
    });

    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "leave_membership",
      result: { status: "left" },
    }));
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual({
      action: "leave_membership",
      result: { status: "left" },
    });
    expect(groupRequest).toHaveBeenCalledWith({
      action: "leave_membership",
      membershipId: "hgm_self_123",
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "leave_membership",
    }))?.kind).toBe("invalid-tool-arguments");
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "leave_membership",
      groupId: "hgrp_hijack",
      membershipId: "hgm_self_123",
    }))?.kind).toBe("invalid-tool-arguments");
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "leave_membership",
      membershipId: "hgm_self_123",
      permissionsUrl: "https://example.test/groups/join/reusable",
    }))?.kind).toBe("invalid-tool-arguments");
  });

  it("parses and executes personal membership reads", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "list_memberships",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }
    expect(request.request).toEqual({ action: "list_memberships" });

    const continuedRequest = readMurphDynamicToolRequest(groupToolCall({
      action: "list_memberships",
      cursor: "membership_page_64",
      disclosureGrantCursor: "disclosure_page_2",
    }));
    expect(continuedRequest).toMatchObject({
      kind: "group",
      request: {
        action: "list_memberships",
        cursor: "membership_page_64",
        disclosureGrantCursor: "disclosure_page_2",
      },
    });
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "list_memberships",
      cursor: "x".repeat(
        HOSTED_RUNTIME_GROUP_MEMBERSHIP_CURSOR_MAX_CODE_POINTS + 1,
      ),
    }))?.kind).toBe("invalid-tool-arguments");
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "list_memberships",
      disclosureGrantCursor: "x".repeat(
        HOSTED_RUNTIME_GROUP_DISCLOSURE_CURSOR_MAX_CODE_POINTS + 1,
      ),
    }))?.kind).toBe("invalid-tool-arguments");

    const response = {
      action: "list_memberships" as const,
      result: {
        disclosureGrants: [],
        disclosureGrantsTruncated: false,
        memberships: [{
          displayName: "Fun-loving runners",
          grantedVaultShareProjectionScopes: [{ projectionKind: "profile-name.v0" as const }],
          kind: "friends",
          memberCount: 7,
          membershipId: "hgm_self_123",
          permissionsUrl: "https://www.withmurph.ai/groups/join/abc123",
          requestedVaultShareProjectionScopes: [{ projectionKind: "hrv-days.v0" as const }],
          role: "member",
          sponsorshipUrl: "https://www.withmurph.ai/groups/fund/funding_locator",
        }],
        nextCursor: null,
        nextDisclosureGrantCursor: null,
        status: "ok" as const,
        truncated: false,
      },
    };
    const groupRequest = vi.fn<GroupToolRequest>(async () => response);
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual(response);
    expect(groupRequest).toHaveBeenCalledWith({ action: "list_memberships" });
  });

  it("parses update_display_name arguments into a bounded rename request", () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: "Weekly Health Crew",
    }));

    expect(request).toMatchObject({
      kind: "group",
      request: {
        action: "update_display_name",
        updateDisplayName: {
          displayName: "Weekly Health Crew",
        },
      },
    });
  });

  it("executes a rename that renamed the chat without a hosted group record", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: "Weekly Health Crew",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const response = {
      action: "update_display_name" as const,
      result: { group: null, status: "ok" as const },
    };
    const groupRequest = vi.fn<GroupToolRequest>(async () => response);
    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    // A null group says nothing either way, so the model gets only the status.
    expect(readGroupToolPayload(result)).toEqual({
      action: "update_display_name",
      result: { status: "ok" },
    });
    expect(MURPH_GROUP_CHAT_TOOL.inputSchema.properties.action.enum)
      .toContain("update_display_name");
  });

  it("rejects invalid update_display_name arguments", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: " ",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: "x".repeat(121),
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: "Valid name",
      groupId: "hgrp_hijack",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "update_display_name",
      displayName: "Valid name",
      linqThread: { chatId: "chat_hijack" },
    }))?.kind).toBe("invalid-tool-arguments");
  });

  it("parses one provider-neutral access offer", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      displayName: "Sunday sleep crew",
      projectionScopes: [
        { projectionKind: "sleep-times.v0" },
        {
          projectionKind: "activity-minutes-days.v1",
          selector: { activityKind: "running" },
        },
        {
          projectionKind: "activity-distance-days.v1",
          selector: { activityKind: "running" },
        },
        {
          projectionKind: "activity-session-count-days.v1",
          selector: { activityKind: "running" },
        },
      ],
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "offer_access",
        displayName: "Sunday sleep crew",
        projectionScopes: [
          { projectionKind: "sleep-times.v0" },
          {
            projectionKind: "activity-minutes-days.v1",
            selector: { activityKind: "running" },
          },
          {
            projectionKind: "activity-distance-days.v1",
            selector: { activityKind: "running" },
          },
          {
            projectionKind: "activity-session-count-days.v1",
            selector: { activityKind: "running" },
          },
        ],
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
    }))).toMatchObject({
      kind: "group",
      request: { action: "offer_access" },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
    }))).toMatchObject({
      kind: "group",
      request: {
        action: "offer_access",
        messageRef: FRESH_ASSISTANT_INPUT_ID,
      },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      standaloneLink: true,
    }))).toMatchObject({
      kind: "group",
      request: { action: "offer_access", standaloneLink: true },
    });

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "create_join_link",
    }))?.kind).toBe("invalid-tool-arguments");
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "post_join_offer",
    }))?.kind).toBe("invalid-tool-arguments");
  });

  it("rejects unsupported group kinds and projection kinds", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      kind: "everyone",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "all-health-data" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "activity-minutes-days.v1" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "activity-distance-days.v1" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{
        projectionKind: "activity-session-count-days.v1",
        selector: { activityKind: "running+walking" },
      }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{
        projectionKind: "activity-distance-days.v1",
        selector: { activityKind: "sleep" },
      }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{
        projectionKind: "activity-session-count-days.v1",
        selector: { activityKind: "sleep" },
      }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      intro: "Like this to join.",
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      displayName: "   ",
      projectionScopes: [{ projectionKind: "sleep-times.v0" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      displayName: "a".repeat(121),
      projectionScopes: [{ projectionKind: "sleep-times.v0" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "all-health-data" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      messageTemplate: "Model-authored offer copy.",
      projectionScopes: [{ projectionKind: "sleep-times.v0" }],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [
        { projectionKind: "sleep-times.v0" },
        { projectionKind: "sleep-times.v0" },
      ],
    }))?.kind).toBe("invalid-tool-arguments");

    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      standaloneLink: "yes",
    }))?.kind).toBe("invalid-tool-arguments");
  });

  it("maps provider-neutral access offers to native consent or an exact link", async () => {
    const group = {
      displayName: "Private group label",
      id: "private-group-id",
      kind: "friends" as const,
      memberCount: 0,
      members: [],
      requestedVaultShareProjectionKinds: ["steps-days.v0" as const],
      requestedVaultShareProjectionScopes: [
        { projectionKind: "steps-days.v0" as const },
      ],
      status: "active" as const,
    };
    const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
      request.action === "create_join_link"
        ? {
            action: request.action,
            result: {
              group,
              joinUrl: "https://example.test/groups/join/exact",
              offeredAt: "2026-07-31T12:00:00.000Z",
              status: "ok",
            },
          }
        : request.action === "post_join_offer"
          ? {
              action: request.action,
              result: {
                group,
                joinUrl: "https://example.test/groups/join/native-hidden",
                offeredAt: "2026-07-31T12:01:00.000Z",
                offerState: "posted",
                status: "sent",
              },
            }
          : (() => {
              throw new Error(`Unexpected group action ${request.action}.`);
            })()
    );

    const standalone = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      displayName: "Sunday sleep crew",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
      standaloneLink: true,
    }));
    const native = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (
      !standalone
      || standalone.kind !== "group"
      || !native
      || native.kind !== "group"
    ) {
      throw new Error("Expected access-offer requests.");
    }

    const standaloneResult = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request: standalone,
      vaultRoot: null,
    });
    const nativeResult = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request: native,
      vaultRoot: null,
    });

    expect(groupRequest).toHaveBeenNthCalledWith(1, {
      action: "create_join_link",
      joinLink: {
        displayName: "Sunday sleep crew",
        requestedVaultShareProjectionScopes: [
          { projectionKind: "steps-days.v0" },
        ],
      },
    });
    expect(groupRequest).toHaveBeenNthCalledWith(2, {
      action: "post_join_offer",
      joinOffer: {
        messageTemplate: HOSTED_RUNTIME_GROUP_JOIN_OFFER_LEGACY_MESSAGE_TEMPLATE,
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
      },
    });
    expect(readGroupToolPayload(standaloneResult)).toEqual({
      action: "offer_access",
      result: {
        joinUrl: "https://example.test/groups/join/exact",
        presentation: "link",
        recencyEvidence: "unavailable",
        status: "ok",
      },
    });
    expect(readGroupToolPayload(nativeResult)).toEqual({
      action: "offer_access",
      result: {
        offeredAt: "2026-07-31T12:01:00.000Z",
        presentation: "native",
        recencyEvidence: "eligible",
        responseHandling: GROUP_ACCESS_FRESH_NATIVE_RESPONSE_HANDLING,
        status: "ok",
      },
    });
    expect(JSON.stringify(readGroupToolPayload(standaloneResult))).not.toContain(
      "private-group-id",
    );
    expect(JSON.stringify(readGroupToolPayload(nativeResult))).not.toContain(
      "native-hidden",
    );
    expect(standaloneResult.finalActionPatch).toBeUndefined();
    expect(nativeResult.finalActionPatch).toBeUndefined();
  });

  it("binds an explicit native access repost to the exact current Message ref", async () => {
    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "post_join_offer",
      result: {
        group: {
          displayName: null,
          id: "private-group-id",
          kind: "friends",
          memberCount: 0,
          members: [],
          requestedVaultShareProjectionKinds: ["steps-days.v0"],
          requestedVaultShareProjectionScopes: [
            { projectionKind: "steps-days.v0" },
          ],
          status: "active",
        },
        joinUrl: "https://example.test/groups/join/native-hidden",
        offerState: "posted",
        status: "sent",
      },
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      message_ref: FRESH_ASSISTANT_INPUT_ID,
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected access-offer repost request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_group"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(groupRequest).toHaveBeenCalledWith({
      action: "post_join_offer",
      joinOffer: {
        messageTemplate: HOSTED_RUNTIME_GROUP_JOIN_OFFER_LEGACY_MESSAGE_TEMPLATE,
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
      },
      repostOriginAssistantInputId: FRESH_ASSISTANT_INPUT_ID,
    });
    expect(readGroupToolPayload(result)).toMatchObject({
      action: "offer_access",
      result: { presentation: "native", status: "ok" },
    });

    const wrongMessageRequest = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      message_ref: EARLIER_ASSISTANT_INPUT_ID,
    }));
    if (!wrongMessageRequest || wrongMessageRequest.kind !== "group") {
      throw new Error("Expected access-offer repost request.");
    }
    const rejected = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_group"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 2,
      progressDelivery: null,
      request: wrongMessageRequest,
      vaultRoot: null,
    });
    expect(rejected.rpcResult.success).toBe(false);
    expect(groupRequest).toHaveBeenCalledTimes(1);
  });

  it("shows a fresh exact link for a reused native offer and fails closed without recency evidence", async () => {
    const group = {
      displayName: null,
      id: "private-group-id",
      kind: "friends" as const,
      memberCount: 0,
      members: [],
      requestedVaultShareProjectionKinds: ["steps-days.v0" as const],
      requestedVaultShareProjectionScopes: [
        { projectionKind: "steps-days.v0" as const },
      ],
      status: "active" as const,
    };
    const responses: GroupToolResponse[] = [
      {
        action: "post_join_offer",
        result: {
          group,
          joinUrl: "https://example.test/groups/join/reused",
          offeredAt: "2026-07-31T12:02:00.000Z",
          offerState: "existing",
          status: "sent",
        },
      },
      {
        action: "post_join_offer",
        result: {
          group,
          joinUrl: "https://example.test/groups/join/legacy-hidden",
          status: "sent",
        },
      },
      {
        action: "post_join_offer",
        result: {
          group,
          joinUrl: "https://example.test/groups/join/replayed-native",
          offerState: "posted",
          status: "sent",
        },
      },
    ];
    const groupRequest = vi.fn<GroupToolRequest>(async () => {
      const response = responses.shift();
      if (!response) throw new Error("Missing test response.");
      return response;
    });
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected access-offer request.");
    }

    const reusedResult = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });
    const legacyResult = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 2,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });
    const replayedProviderResult = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 3,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(readGroupToolPayload(reusedResult)).toEqual({
      action: "offer_access",
      result: {
        joinUrl: "https://example.test/groups/join/reused",
        presentation: "link",
        recencyEvidence: "unavailable",
        status: "ok",
      },
    });
    expect(readGroupToolPayload(legacyResult)).toEqual({
      action: "offer_access",
      result: {
        presentation: "native",
        recencyEvidence: "unavailable",
        status: "ok",
      },
    });
    expect(readGroupToolPayload(replayedProviderResult)).toEqual({
      action: "offer_access",
      result: {
        presentation: "native",
        recencyEvidence: "unavailable",
        status: "ok",
      },
    });
    expect(reusedResult.finalActionPatch).toBeUndefined();
    expect(legacyResult.finalActionPatch).toBeUndefined();
    expect(replayedProviderResult.finalActionPatch).toBeUndefined();
  });

  it("normalizes a host-substituted access link after requesting the native path", async () => {
    const groupRequest = vi.fn<GroupToolRequest>(async (request) => {
      expect(request).toEqual({
        action: "post_join_offer",
        joinOffer: {
          messageTemplate: HOSTED_RUNTIME_GROUP_JOIN_OFFER_LEGACY_MESSAGE_TEMPLATE,
          projectionScopes: [{ projectionKind: "steps-days.v0" }],
        },
      });
      return {
        action: "create_join_link",
        result: {
          group: {
            displayName: null,
            id: "private-group-id",
            kind: "friends",
            memberCount: 0,
            members: [],
            requestedVaultShareProjectionKinds: ["steps-days.v0"],
            requestedVaultShareProjectionScopes: [
              { projectionKind: "steps-days.v0" },
            ],
            status: "active",
          },
          joinUrl: "https://example.test/groups/join/host-selected",
          offeredAt: "2026-07-31T12:03:00.000Z",
          status: "ok",
        },
      };
    });
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected access-offer request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({ groupRequest }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(groupRequest).toHaveBeenCalledOnce();
    expect(readGroupToolPayload(result)).toEqual({
      action: "offer_access",
      result: {
        joinUrl: "https://example.test/groups/join/host-selected",
        presentation: "link",
        recencyEvidence: "unavailable",
        status: "ok",
      },
    });
    expect(JSON.stringify(readGroupToolPayload(result))).not.toContain(
      "private-group-id",
    );
  });

  it("forwards only the runtime-owned legacy offer template", async () => {
    const modelAuthoredCopy = "Model-authored consent copy must never be forwarded.";
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      messageTemplate: modelAuthoredCopy,
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }))?.kind).toBe("invalid-tool-arguments");

    const groupRequest = vi.fn<GroupToolRequest>(async () => ({
      action: "post_join_offer",
      result: {
        group: null,
        status: "unavailable",
        unavailableReason: "test_unavailable",
      },
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(groupRequest).toHaveBeenCalledWith({
      action: "post_join_offer",
      joinOffer: {
        messageTemplate: HOSTED_RUNTIME_GROUP_JOIN_OFFER_LEGACY_MESSAGE_TEMPLATE,
        projectionScopes: [{ projectionKind: "steps-days.v0" }],
      },
    });
    expect(JSON.stringify(groupRequest.mock.calls)).not.toContain(modelAuthoredCopy);
    expect(readGroupToolPayload(result)).toEqual({
      action: "offer_access",
      result: {
        status: "unavailable",
        unavailableReason: "test_unavailable",
      },
    });
  });

  it("routes the narrow scheduled offer without exposing group metadata", async () => {
    const groupPermissionOfferRequest = vi.fn<GroupPermissionOfferRequest>(
      async () => ({
        action: "create_join_link",
        result: {
          group: {
            displayName: "Private label",
            id: "private-group-id",
            kind: "challenge",
            memberCount: 0,
            members: [],
            requestedVaultShareProjectionKinds: ["steps-days.v0"],
            requestedVaultShareProjectionScopes: [
              { projectionKind: "steps-days.v0" },
            ],
            status: "active",
          },
          joinUrl: "https://example.test/join/offer",
          offeredAt: "2026-07-31T12:04:00.000Z",
          status: "ok",
        },
      }),
    );
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected a scheduled permission-offer request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupPermissionOfferRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(groupPermissionOfferRequest).toHaveBeenCalledWith({
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    });
    expect(readGroupToolPayload(result)).toEqual({
      action: "offer_access",
      result: {
        joinUrl: "https://example.test/join/offer",
        presentation: "link",
        recencyEvidence: "unavailable",
        status: "ok",
      },
    });
    expect(JSON.stringify(readGroupToolPayload(result))).not.toContain("private");
  });

  it("rejects non-canonical scheduled offer evidence", async () => {
    const groupPermissionOfferRequest = vi.fn<GroupPermissionOfferRequest>(
      async () => ({
        action: "create_join_link",
        result: {
          group: {
            displayName: null,
            id: "private-group-id",
            kind: "challenge",
            memberCount: 0,
            members: [],
            requestedVaultShareProjectionKinds: ["steps-days.v0"],
            requestedVaultShareProjectionScopes: [
              { projectionKind: "steps-days.v0" },
            ],
            status: "active",
          },
          joinUrl: "https://example.test/join/offer",
          offeredAt: "2026-07-31T12:04:00Z",
          status: "ok",
        },
      }),
    );
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "offer_access",
      projectionScopes: [{ projectionKind: "steps-days.v0" }],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected a scheduled permission-offer request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupPermissionOfferRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult).toEqual({
      success: false,
      contentItems: [{
        type: "inputText",
        text: "group tool request failed",
      }],
    });
  });

  it("keeps non-offer group mutations unavailable without the full group port", async () => {
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_current",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult).toEqual({
      success: false,
      contentItems: [{
        type: "inputText",
        text: "group tools are unavailable for this turn",
      }],
    });
  });

  it("generates and sends a personalized Murph contact card from fresh direct input", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-contact-card-"));
    try {
      await initializeVault({ vaultRoot });
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      const groupRequest = vi.fn<GroupToolRequest>(async (hostRequest) => {
        if (hostRequest.action !== "share_contact_card") {
          throw new Error(`Unexpected group request: ${hostRequest.action}`);
        }
        return {
          action: "share_contact_card",
          result: { status: "sent" },
        };
      });
      const fetchImpl = vi.fn(async () =>
        jsonResponse({
          data: [{ b64_json: Buffer.from(jpegBytes).toString("base64") }],
          usage: {
            input_tokens: 4,
            output_tokens: 6,
            total_tokens: 10,
          },
        }, {
          headers: {
            "x-request-id": "req_contact_card_image",
          },
        }));
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async () => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: SIGNED_PRIVATE_JPEG_URL,
      }));
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "share_contact_card",
        avatarPrompt: "A friendly square portrait of Murph",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const nextUsageOrdinal = vi.fn(() => 9);
      const result = await executeMurphDynamicToolRequest({
        env: { OPENAI_API_KEY: "openai-test-key" },
        fetchImpl,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_contact_card",
            conversationScope: "direct",
            inboundMailboxItemIds: ["mailbox_contact_card"],
            originSessionId: "session_contact_card",
            recipientKey: "recipient_contact_card",
          }),
          groupRequest,
          privateImageUrlPublish,
        }),
        nextUsageOrdinal,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toMatchObject({
        action: "share_contact_card",
        generatedImage: {
          savedCaptureId: expect.any(String),
          savedImageRef: expect.stringMatching(/^raw\/captures\//u),
        },
        result: { status: "sent" },
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(nextUsageOrdinal).toHaveBeenCalledOnce();
      expect(privateImageUrlPublish).toHaveBeenCalledWith({
        bytes: expect.any(Uint8Array),
        contentType: "image/jpeg",
      });
      expect(groupRequest).toHaveBeenCalledExactlyOnceWith({
        action: "share_contact_card",
        contactCardImageUrl: SIGNED_PRIVATE_JPEG_URL,
        // Host-owned accepted-input identity, never the tool call id.
        contactCardShareKey: FRESH_ASSISTANT_INPUT_ID,
      });
      expect(result.usageDraft).toMatchObject({ providerRequestOrdinal: 9 });
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("returns an unconfirmed contact-card send to the model instead of a failed tool call", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-contact-card-unconfirmed-"));
    try {
      await initializeVault({ vaultRoot });
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      const groupRequest = vi.fn<GroupToolRequest>(async (hostRequest) => {
        if (hostRequest.action !== "share_contact_card") {
          throw new Error(`Unexpected group request: ${hostRequest.action}`);
        }
        return {
          action: "share_contact_card",
          result: { status: "unconfirmed" },
        };
      });
      const fetchImpl = vi.fn(async () =>
        jsonResponse({
          data: [{ b64_json: Buffer.from(jpegBytes).toString("base64") }],
          usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 },
        }));
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "share_contact_card",
        avatarPrompt: "A friendly square portrait of Murph",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: { OPENAI_API_KEY: "openai-test-key" },
        fetchImpl,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_contact_card_unconfirmed",
            conversationScope: "direct",
            inboundMailboxItemIds: ["mailbox_contact_card_unconfirmed"],
            originSessionId: "session_contact_card_unconfirmed",
            recipientKey: "recipient_contact_card_unconfirmed",
          }),
          groupRequest,
          privateImageUrlPublish: vi.fn<
            AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
          >(async () => ({
            expiresAt: "2033-05-18T03:33:20.000Z",
            url: SIGNED_PRIVATE_JPEG_URL,
          })),
        }),
        nextUsageOrdinal: () => 9,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      // The card may be in the conversation. The model must be able to say so,
      // which it cannot do from a failed tool call carrying no status.
      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toMatchObject({
        action: "share_contact_card",
        result: { status: "unconfirmed" },
      });
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("keeps contact-card and group-avatar generated captures in separate retry scopes", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-avatar-scope-"));
    try {
      await initializeVault({ vaultRoot });
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      const groupRequest = vi.fn<GroupToolRequest>(async (request) => {
        if (request.action === "share_contact_card") {
          return {
            action: "share_contact_card",
            result: { status: "sent" },
          };
        }
        if (request.action === "preflight_set_chat_avatar") {
          return {
            action: "preflight_set_chat_avatar",
            result: { status: "ok" },
          };
        }
        if (request.action === "set_chat_avatar") {
          return {
            action: "set_chat_avatar",
            result: { status: "requested" },
          };
        }
        throw new Error(`Unexpected group request: ${request.action}`);
      });
      let generationOrdinal = 0;
      const fetchImpl = vi.fn(async (
        _input: string | URL | Request,
        _init?: RequestInit,
      ) => {
        generationOrdinal += 1;
        const bytes = generationOrdinal === 1 ? jpegBytes : webpBytes;
        return jsonResponse({
          data: [{ b64_json: Buffer.from(bytes).toString("base64") }],
          usage: {
            input_tokens: 4,
            output_tokens: 6,
            total_tokens: 10,
          },
        });
      });
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async ({ contentType }) => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: contentType === "image/jpeg"
          ? SIGNED_PRIVATE_JPEG_URL
          : SIGNED_PRIVATE_IMAGE_URL,
      }));
      const callId = "call_shared_generated_avatar_scope";
      const contactRequest = readMurphDynamicToolRequest(groupToolCall({
        action: "share_contact_card",
        avatarPrompt: "A friendly square portrait of Murph",
      }, { callId, id: 210 }));
      const groupAvatarRequest = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        avatarSource: "generate",
        prompt: "A clean square badge for our group",
      }, { callId, id: 211 }));
      if (
        !contactRequest
        || !groupAvatarRequest
        || contactRequest.kind !== "group"
        || groupAvatarRequest.kind !== "group"
      ) {
        throw new Error("Expected generated avatar requests.");
      }
      const hostedToolContext = createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_avatar_scope",
          conversationScope: "direct",
          inboundMailboxItemIds: ["mailbox_avatar_scope"],
          originSessionId: "session_avatar_scope",
          recipientKey: "recipient_avatar_scope",
        }),
        groupRequest,
        privateImageUrlPublish,
      });
      let usageOrdinal = 1;

      const contactResult = await executeMurphDynamicToolRequest({
        env: { OPENAI_API_KEY: "openai-test-key" },
        fetchImpl,
        hostedToolContext,
        nextUsageOrdinal: () => usageOrdinal++,
        progressDelivery: null,
        request: contactRequest,
        vaultRoot,
      });
      const groupAvatarResult = await executeMurphDynamicToolRequest({
        env: { OPENAI_API_KEY: "openai-test-key" },
        fetchImpl,
        hostedToolContext,
        nextUsageOrdinal: () => usageOrdinal++,
        progressDelivery: null,
        request: groupAvatarRequest,
        vaultRoot,
      });

      expect(contactResult.rpcResult.success).toBe(true);
      expect(groupAvatarResult.rpcResult.success).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const contactCardRequestBody = JSON.parse(String(
        fetchImpl.mock.calls[0]?.[1]?.body,
      ));
      const groupAvatarRequestBody = JSON.parse(String(
        fetchImpl.mock.calls[1]?.[1]?.body,
      ));
      expect(contactCardRequestBody).toMatchObject({
        output_compression: 40,
        output_format: "jpeg",
      });
      expect(groupAvatarRequestBody).not.toHaveProperty("output_compression");
      expect(privateImageUrlPublish).toHaveBeenNthCalledWith(1, {
        bytes: expect.any(Uint8Array),
        contentType: "image/jpeg",
      });
      expect(privateImageUrlPublish).toHaveBeenNthCalledWith(2, {
        bytes: expect.any(Uint8Array),
        contentType: "image/webp",
      });
      expect(groupRequest).toHaveBeenCalledTimes(3);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("rejects generated contact cards outside fresh direct input", async () => {
    const groupRequest = vi.fn<GroupToolRequest>();
    const fetchImpl = vi.fn();
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      avatarPrompt: "A friendly square portrait of Murph",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: { OPENAI_API_KEY: "openai-test-key" },
      fetchImpl: fetchImpl as typeof fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
          conversationId: "conversation_group",
          conversationScope: "group",
          inboundMailboxItemIds: ["mailbox_group"],
          originSessionId: "session_group",
          recipientKey: "recipient_group",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult).toEqual({
      contentItems: [{
        text: "personalized contact cards require a fresh user request in a personal direct conversation",
        type: "inputText",
      }],
      success: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "SMS",
      status: {
        status: "unavailable" as const,
        unavailableReason: "sms_attachments_unsupported",
      },
    },
    {
      label: "a missing or ambiguous direct route",
      status: {
        status: "unavailable" as const,
        unavailableReason: "direct_attachment_route_unavailable",
      },
    },
  ])(
    "refuses generated contact cards on $label before any generation work",
    async ({ status }) => {
      const groupRequest = vi.fn<GroupToolRequest>();
      const fetchImpl = vi.fn();
      const privateImageUrlPublish = vi.fn();
      const persistGeneratedImageCapture = vi.fn();
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "share_contact_card",
        avatarPrompt: "A friendly square portrait of Murph",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: { OPENAI_API_KEY: "openai-test-key" },
        fetchImpl: fetchImpl as typeof fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_direct",
            conversationScope: "direct",
            inboundMailboxItemIds: ["mailbox_direct"],
            originSessionId: "session_direct",
            recipientKey: "recipient_direct",
          }),
          directAttachmentRouteStatus: () => status,
          groupRequest,
          persistGeneratedImageCapture,
          privateImageUrlPublish,
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot: null,
      });

      expect(readGroupToolPayload(result)).toEqual({
        action: "share_contact_card",
        result: status,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(persistGeneratedImageCapture).not.toHaveBeenCalled();
      expect(privateImageUrlPublish).not.toHaveBeenCalled();
      expect(groupRequest).not.toHaveBeenCalled();
    },
  );

  it("keeps the route probe across execution-context normalization", async () => {
    const groupRequest = vi.fn<GroupToolRequest>();
    const fetchImpl = vi.fn();
    const privateImageUrlPublish = vi.fn();
    const persistGeneratedImageCapture = vi.fn();
    const status = {
      status: "unavailable" as const,
      unavailableReason: "sms_attachments_unsupported",
    };
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      avatarPrompt: "A friendly square portrait of Murph",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    // The engine rebuilds the hosted group tool before any tool runs. A probe
    // that does not survive that rebuild reads as admission downstream, so the
    // tool the executor sees must come through the real normalization.
    const normalized = normalizeAssistantExecutionContext({
      hosted: {
        groupTool: {
          directAttachmentRouteStatus: () => status,
          request: groupRequest,
        },
        memberId: "member_direct",
        userEnvKeys: [],
      },
    } as never);
    const normalizedGroupTool = normalized.hosted?.groupTool;
    expect(normalizedGroupTool?.directAttachmentRouteStatus).toEqual(
      expect.any(Function),
    );
    expect(normalizedGroupTool?.directAttachmentRouteStatus?.()).toEqual(status);

    const result = await executeMurphDynamicToolRequest({
      env: { OPENAI_API_KEY: "openai-test-key" },
      fetchImpl: fetchImpl as typeof fetch,
      hostedToolContext: {
        ...createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_direct",
            conversationScope: "direct",
            inboundMailboxItemIds: ["mailbox_direct"],
            originSessionId: "session_direct",
            recipientKey: "recipient_direct",
          }),
          groupRequest,
          persistGeneratedImageCapture,
          privateImageUrlPublish,
        }),
        groupTool: normalizedGroupTool ?? null,
      },
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(readGroupToolPayload(result)).toEqual({
      action: "share_contact_card",
      result: status,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(persistGeneratedImageCapture).not.toHaveBeenCalled();
    expect(privateImageUrlPublish).not.toHaveBeenCalled();
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it("rejects generated contact cards without fresh accepted direct input", async () => {
    const groupRequest = vi.fn<GroupToolRequest>();
    const fetchImpl = vi.fn();
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "share_contact_card",
      avatarPrompt: "A friendly square portrait of Murph",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: { OPENAI_API_KEY: "openai-test-key" },
      fetchImpl: fetchImpl as typeof fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentUserActionScope: () => ({
          acceptedInputIds: [],
          conversationId: "conversation_direct",
          conversationScope: "direct",
          inboundMailboxItemIds: [],
          originSessionId: "session_direct",
          recipientKey: "recipient_direct",
        }),
        groupRequest,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult).toEqual({
      contentItems: [{
        text: "personalized contact cards require a fresh user request in a personal direct conversation",
        type: "inputText",
      }],
      success: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(groupRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["user-sent", "raw/inbox/avatar.png"],
    [
      "Murph-generated canonical capture",
      "raw/captures/2026/08/generated-avatar/avatar.png",
    ],
  ] as const)("uploads a %s image ref before setting the group avatar", async (
    _source,
    imageRef,
  ) => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-"));
    try {
      await mkdir(dirname(join(vaultRoot, imageRef)), { recursive: true });
      await writeFile(
        join(vaultRoot, imageRef),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        ),
      );

      const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
        request.action === "preflight_set_chat_avatar"
          ? {
              action: "preflight_set_chat_avatar",
              result: { status: "ok" },
            }
          : {
              action: "set_chat_avatar",
              result: { status: "requested" },
            });
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async () => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: SIGNED_PRIVATE_IMAGE_URL,
      }));
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        alt: "Our group avatar",
        avatarSource: "image_ref",
        imageRef,
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          groupRequest,
          privateImageUrlPublish,
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toEqual({
        action: "set_chat_avatar",
        result: { status: "requested" },
      });
      expect(JSON.stringify(readGroupToolPayload(result))).not.toContain(
        "murph-hosted.cobuildwithus.workers.dev",
      );
      expect(result.responseMediaPatch).toBeUndefined();
      expect(groupRequest).toHaveBeenNthCalledWith(
        1,
        { action: "preflight_set_chat_avatar" },
      );
      expect(privateImageUrlPublish).toHaveBeenCalledOnce();
      expect(privateImageUrlPublish.mock.calls[0]?.[0]).toEqual({
        bytes: expect.any(Uint8Array),
        contentType: "image/png",
      });
      expect(groupRequest).toHaveBeenNthCalledWith(
        2,
        { action: "set_chat_avatar", groupChatIconUrl: SIGNED_PRIVATE_IMAGE_URL },
      );
      expect(groupRequest.mock.invocationCallOrder[0])
        .toBeLessThan(privateImageUrlPublish.mock.invocationCallOrder[0]!);
      expect(privateImageUrlPublish.mock.invocationCallOrder[0])
        .toBeLessThan(groupRequest.mock.invocationCallOrder[1]!);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("keeps an undelivered generated completion image out of a later avatar update", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-pending-"));
    const imageRef = "raw/captures/2026/08/pending-avatar/avatar.png";
    const sessionId = "session_pending_generated_avatar";
    const completionTurnId = "turn_pending_generated_avatar_completion";
    const deliveryTurnId = "turn_pending_generated_avatar_delivery";
    const imageBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    );
    const media = {
      alt: "Pending generated avatar",
      contentType: "image/png",
      filename: "avatar.png",
      kind: "vault_image",
      ref: imageRef,
      sha256: sha256Hex(imageBytes),
      sizeBytes: imageBytes.byteLength,
      source: "gpt-image-2",
    } as const;
    try {
      await mkdir(dirname(join(vaultRoot, imageRef)), { recursive: true });
      await writeFile(join(vaultRoot, imageRef), imageBytes);
      const transcriptEntries = await appendAssistantTranscriptEntries(
        vaultRoot,
        sessionId,
        [{
          kind: "status",
          text: buildAssistantGeneratedImageDeliveryTranscriptMarkerText({
            contentType: media.contentType,
            deliveryContextOrdinal: 0,
            ref: media.ref,
            sha256: media.sha256,
            sizeBytes: media.sizeBytes,
            turnId: completionTurnId,
          }),
        }],
      );
      const intent = await createAssistantOutboxIntent({
        channel: "linq",
        explicitTarget: "thread-pending-avatar",
        media: [media],
        message: "Pending generated avatar",
        sessionId,
        threadId: "thread-pending-avatar",
        threadIsDirect: false,
        turnId: deliveryTurnId,
        vault: vaultRoot,
      });

      const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
        request.action === "preflight_set_chat_avatar"
          ? {
              action: "preflight_set_chat_avatar",
              result: { status: "ok" },
            }
          : {
              action: "set_chat_avatar",
              result: { status: "requested" },
            });
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async () => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: SIGNED_PRIVATE_IMAGE_URL,
      }));
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        alt: "Our group avatar",
        avatarSource: "image_ref",
        imageRef,
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_pending_avatar",
            conversationScope: "group",
            inboundMailboxItemIds: ["mailbox_pending_avatar"],
            originSessionId: sessionId,
            recipientKey: "recipient_pending_avatar",
          }),
          groupRequest,
          privateImageUrlPublish,
          verifyGeneratedImageDelivery: async (candidate) =>
            resolveAssistantGeneratedImageDelivery({
              currentMedia: candidate,
              imageRef: candidate.imageRef,
              intents: await listAssistantOutboxIntents(vaultRoot),
              sessionId,
              transcriptEntries: await listAssistantTranscriptEntries(
                vaultRoot,
                sessionId,
              ),
            }),
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(result.rpcResult).toEqual({
        contentItems: [{
          text: "generated image must be visible before it can become the group avatar",
          type: "inputText",
        }],
        success: false,
      });
      expect(groupRequest).toHaveBeenCalledOnce();
      expect(groupRequest).toHaveBeenCalledWith({
        action: "preflight_set_chat_avatar",
      });
      expect(privateImageUrlPublish).not.toHaveBeenCalled();

      const sentAt = "2026-08-10T12:00:00.000Z";
      const delivered = {
        channel: "linq",
        idempotencyKey: "pending-avatar-delivery",
        messageLength: intent.message.length,
        providerMessageEffects: [{
          carriesIntentMedia: true as const,
          message: intent.message,
          providerMessageId: "linq-message-pending-avatar",
        }],
        providerMessageId: "linq-message-pending-avatar",
        providerMessageIds: ["linq-message-pending-avatar"],
        providerThreadId: "thread-pending-avatar",
        sentAt,
        target: "thread-pending-avatar",
        targetKind: "thread" as const,
      };
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        generatedImageOriginKnown: true,
        imageRef,
        intents: [intent],
        sessionId,
        transcriptEntries: [],
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [intent],
        sessionId,
        transcriptEntries: [],
      })).toBe(true);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{
          ...intent,
          delivery: {
            ...delivered,
            providerMessageEffects: delivered.providerMessageEffects.map(
              ({ carriesIntentMedia: _ignored, ...effect }) => effect,
            ),
          },
          status: "retryable",
        }],
        sessionId,
        transcriptEntries,
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        generatedImageOriginKnown: true,
        imageRef,
        intents: [{
          ...intent,
          delivery: delivered,
          status: "retryable",
        }],
        sessionId,
        transcriptEntries: [],
      })).toBe(true);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{
          ...intent,
          delivery: delivered,
          status: "sending",
        }],
        sessionId: "session_pending_generated_avatar_other",
        transcriptEntries,
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{ ...intent, delivery: delivered, status: "sending" }],
        sessionId,
        transcriptEntries,
      })).toBe(true);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{
          ...intent,
          delivery: delivered,
          media: [{
            ...media,
            sha256: "b".repeat(64),
          }],
          status: "sending",
        }],
        sessionId,
        transcriptEntries,
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{ ...intent, delivery: delivered, status: "failed" }],
        sessionId,
        transcriptEntries,
      })).toBe(true);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{
          ...intent,
          delivery: delivered,
          deliveryConfirmationPending: true,
          status: "retryable",
        }],
        sessionId,
        transcriptEntries,
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{ ...intent, delivery: delivered, status: "abandoned" }],
        sessionId,
        transcriptEntries,
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{
          ...intent,
          delivery: {
            ...delivered,
            providerMessageEffects: [
              ...delivered.providerMessageEffects,
              ...delivered.providerMessageEffects,
            ],
          },
          status: "failed",
        }],
        sessionId,
        transcriptEntries,
      })).toBe(false);
      expect(resolveAssistantGeneratedImageDelivery({
        currentMedia: media,
        imageRef,
        intents: [{ ...intent, status: "failed" }],
        sessionId,
        transcriptEntries,
      })).toBe(false);
      await saveAssistantOutboxIntent(vaultRoot, {
        ...intent,
        delivery: delivered,
        sentAt,
        status: "sent",
        updatedAt: sentAt,
      });
      const deliveredResult = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_pending_avatar",
            conversationScope: "group",
            inboundMailboxItemIds: ["mailbox_pending_avatar"],
            originSessionId: sessionId,
            recipientKey: "recipient_pending_avatar",
          }),
          groupRequest,
          privateImageUrlPublish,
          verifyGeneratedImageDelivery: async (candidate) =>
            resolveAssistantGeneratedImageDelivery({
              currentMedia: candidate,
              imageRef: candidate.imageRef,
              intents: await listAssistantOutboxIntents(vaultRoot),
              sessionId,
              transcriptEntries: await listAssistantTranscriptEntries(
                vaultRoot,
                sessionId,
              ),
            }),
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(deliveredResult.rpcResult.success).toBe(true);
      expect(groupRequest).toHaveBeenCalledTimes(3);
      expect(privateImageUrlPublish).toHaveBeenCalledOnce();

      await writeFile(join(vaultRoot, imageRef), Buffer.from(webpBytes));
      const replacedResult = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          currentUserActionScope: () => ({
            acceptedInputIds: [FRESH_ASSISTANT_INPUT_ID],
            conversationId: "conversation_pending_avatar",
            conversationScope: "group",
            inboundMailboxItemIds: ["mailbox_pending_avatar"],
            originSessionId: sessionId,
            recipientKey: "recipient_pending_avatar",
          }),
          groupRequest,
          privateImageUrlPublish,
          verifyGeneratedImageDelivery: async (candidate) =>
            resolveAssistantGeneratedImageDelivery({
              currentMedia: candidate,
              imageRef: candidate.imageRef,
              intents: await listAssistantOutboxIntents(vaultRoot),
              sessionId,
              transcriptEntries: await listAssistantTranscriptEntries(
                vaultRoot,
                sessionId,
              ),
            }),
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });
      expect(replacedResult.rpcResult).toEqual({
        contentItems: [{
          text: "generated image must be visible before it can become the group avatar",
          type: "inputText",
        }],
        success: false,
      });
      expect(groupRequest).toHaveBeenCalledTimes(4);
      expect(privateImageUrlPublish).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("requires visible generated references before generating a group avatar", async () => {
    const vaultRoot = await mkdtemp(join(
      tmpdir(),
      "assistant-codex-group-avatar-generated-reference-",
    ));
    const generatedRef = "raw/captures/2026/08/generated-reference/avatar.png";
    const ordinaryRef = "raw/captures/2026/08/ordinary-reference/avatar.png";
    const sessionId = "session_generated_avatar_reference";
    const completionTurnId = "turn_generated_avatar_reference_completion";
    const deliveryTurnId = "turn_generated_avatar_reference_delivery";
    const imageBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    );
    const media = {
      alt: "Generated avatar reference",
      contentType: "image/png",
      filename: "avatar.png",
      kind: "vault_image",
      ref: generatedRef,
      sha256: sha256Hex(imageBytes),
      sizeBytes: imageBytes.byteLength,
      source: "gpt-image-2",
    } as const;
    try {
      await initializeVault({ vaultRoot });
      for (const imageRef of [generatedRef, ordinaryRef]) {
        await mkdir(dirname(join(vaultRoot, imageRef)), { recursive: true });
        await writeFile(join(vaultRoot, imageRef), imageBytes);
      }
      await appendAssistantTranscriptEntries(vaultRoot, sessionId, [{
        kind: "status",
        text: buildAssistantGeneratedImageDeliveryTranscriptMarkerText({
          contentType: media.contentType,
          deliveryContextOrdinal: 0,
          ref: media.ref,
          sha256: media.sha256,
          sizeBytes: media.sizeBytes,
          turnId: completionTurnId,
        }),
      }]);
      const intent = await createAssistantOutboxIntent({
        channel: "linq",
        explicitTarget: "thread-generated-avatar-reference",
        media: [media],
        message: "Generated avatar reference",
        sessionId,
        threadId: "thread-generated-avatar-reference",
        threadIsDirect: false,
        turnId: deliveryTurnId,
        vault: vaultRoot,
      });
      const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
        request.action === "preflight_set_chat_avatar"
          ? {
              action: "preflight_set_chat_avatar",
              result: { status: "ok" },
            }
          : {
              action: "set_chat_avatar",
              result: { status: "requested" },
            });
      const fetchImpl = vi.fn(async () =>
        jsonResponse({
          data: [{ b64_json: Buffer.from(webpBytes).toString("base64") }],
          usage: {
            input_tokens: 4,
            output_tokens: 6,
            total_tokens: 10,
          },
        }));
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async () => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: SIGNED_PRIVATE_IMAGE_URL,
      }));
      let requestOrdinal = 0;
      const run = async (referenceImageRefs: string[]) => {
        const currentRequestOrdinal = requestOrdinal++;
        const request = readMurphDynamicToolRequest(groupToolCall({
          action: "set_chat_avatar",
          alt: "Our generated avatar",
          avatarSource: "generate",
          prompt: "A clean square badge based on these references",
          referenceImageRefs,
        }, {
          callId: `call_generated_avatar_reference_${currentRequestOrdinal}`,
          id: 300 + currentRequestOrdinal,
        }));
        if (!request || request.kind !== "group") {
          throw new Error("Expected group request.");
        }
        return await executeMurphDynamicToolRequest({
          env: { OPENAI_API_KEY: "openai-test-key" },
          fetchImpl,
          hostedToolContext: createGroupHostedToolContext({
            groupRequest,
            privateImageUrlPublish,
            verifyGeneratedImageDelivery: async (candidate) =>
              resolveAssistantGeneratedImageDelivery({
                currentMedia: candidate,
                imageRef: candidate.imageRef,
                intents: await listAssistantOutboxIntents(vaultRoot),
                sessionId,
                transcriptEntries: await listAssistantTranscriptEntries(
                  vaultRoot,
                  sessionId,
                ),
              }),
          }),
          nextUsageOrdinal: () => 1,
          progressDelivery: null,
          request,
          vaultRoot,
        });
      };

      const hiddenResult = await run([generatedRef]);
      expect(hiddenResult.rpcResult).toEqual({
        contentItems: [{
          text: "generated image must be visible before it can become the group avatar",
          type: "inputText",
        }],
        success: false,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(privateImageUrlPublish).not.toHaveBeenCalled();
      expect(groupRequest).toHaveBeenCalledExactlyOnceWith({
        action: "preflight_set_chat_avatar",
      });

      const mixedResult = await run([ordinaryRef, generatedRef]);
      expect(mixedResult.rpcResult.success).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(privateImageUrlPublish).not.toHaveBeenCalled();
      expect(groupRequest).toHaveBeenCalledTimes(2);

      const sentAt = "2026-08-10T12:00:00.000Z";
      await saveAssistantOutboxIntent(vaultRoot, {
        ...intent,
        delivery: {
          channel: "linq",
          idempotencyKey: "generated-avatar-reference-delivery",
          messageLength: intent.message.length,
          providerMessageEffects: [{
            carriesIntentMedia: true,
            message: intent.message,
            providerMessageId: "linq-message-generated-avatar-reference",
          }],
          providerMessageId: "linq-message-generated-avatar-reference",
          providerMessageIds: ["linq-message-generated-avatar-reference"],
          providerThreadId: "thread-generated-avatar-reference",
          sentAt,
          target: "thread-generated-avatar-reference",
          targetKind: "thread",
        },
        sentAt,
        status: "sent",
        updatedAt: sentAt,
      });

      const deliveredResult = await run([generatedRef]);
      expect(deliveredResult.rpcResult.success).toBe(true);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(privateImageUrlPublish).toHaveBeenCalledOnce();
      expect(groupRequest).toHaveBeenCalledTimes(4);

      await writeFile(join(vaultRoot, generatedRef), Buffer.from(webpBytes));
      const replacedResult = await run([generatedRef]);
      expect(replacedResult.rpcResult).toEqual({
        contentItems: [{
          text: "generated image must be visible before it can become the group avatar",
          type: "inputText",
        }],
        success: false,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(privateImageUrlPublish).toHaveBeenCalledOnce();
      expect(groupRequest).toHaveBeenCalledTimes(5);

      const ordinaryResult = await run([ordinaryRef]);
      expect(ordinaryResult.rpcResult.success).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(privateImageUrlPublish).toHaveBeenCalledTimes(2);
      expect(groupRequest).toHaveBeenCalledTimes(7);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("shows bounded provider diagnostics for a rejected group avatar update", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-"));
    try {
      await mkdir(join(vaultRoot, "raw", "inbox"), { recursive: true });
      await writeFile(
        join(vaultRoot, "raw", "inbox", "avatar.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
        request.action === "preflight_set_chat_avatar"
          ? {
              action: "preflight_set_chat_avatar",
              result: { status: "ok" },
            }
          : {
              action: "set_chat_avatar",
              result: {
                providerErrorCode: 5006,
                providerErrorMessage: "The avatar image type was not accepted.",
                status: "unavailable",
                unavailableReason: "provider_unavailable",
              },
            });
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        avatarSource: "image_ref",
        imageRef: "raw/inbox/avatar.png",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({
          groupRequest,
          privateImageUrlPublish: async () => ({
            expiresAt: "2033-05-18T03:33:20.000Z",
            url: SIGNED_PRIVATE_IMAGE_URL,
          }),
        }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toEqual({
        action: "set_chat_avatar",
        result: {
          providerErrorCode: 5006,
          providerErrorMessage: "The avatar image type was not accepted.",
          status: "unavailable",
          unavailableReason: "provider_unavailable",
        },
      });
      expect(JSON.stringify(readGroupToolPayload(result))).not.toContain(
        "murph-hosted.cobuildwithus.workers.dev",
      );
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("saves generated group avatars to the vault before setting the group avatar", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-generated-"));
    try {
      await initializeVault({ vaultRoot });
      const existingImagePath = join(vaultRoot, "existing-generated.webp");
      await writeFile(existingImagePath, webpBytes);
      const oldRecordedAt = new Date(
        Date.now() - 16 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const addExistingGeneratedCapture = async (lookupKey: string) =>
        await addCaptureWithLookup({
          attachments: [{
            role: "media_1",
            sourcePath: existingImagePath,
          }],
          draft: {
            note: "Assistant-generated image saved for later visual reuse.",
            occurredAt: oldRecordedAt,
            recordedAt: oldRecordedAt,
            source: "derived",
            tags: ["assistant-generated-image", "generated-image"],
            title: "Generated image",
          },
          lookupAttachmentRole: "media_1",
          lookupKey,
          rawImport: {
            importKind: "capture",
            importedAt: oldRecordedAt,
            provenance: {
              family: "capture",
              generatedImage: { schema: "murph.generated-image.v1" },
              mediaCount: 1,
            },
            source: "murph.generate_image",
          },
          vaultRoot,
        });
      const retiredExisting = await addExistingGeneratedCapture(
        "generated:legacy-retired",
      );
      const liveExisting = await addExistingGeneratedCapture(
        "generated:legacy-live",
      );
      await expect(runGeneratedImageCaptureRetention({
        now: new Date(),
        protectedCaptureIds: [liveExisting.event.id],
        vaultRoot,
      })).resolves.toMatchObject({ retiredCaptureCount: 1 });
      const lookupPath = join(vaultRoot, CAPTURE_LOOKUP_INDEX_PATH);
      const lazyLookupBytes = await readFile(lookupPath);
      await rm(lookupPath);
      let lookupMaterialized = false;
      const materializeWorkspaceArtifacts = vi.fn(async (
        relativePaths: readonly string[],
      ) => {
        if (
          relativePaths.includes(CAPTURE_LOOKUP_INDEX_PATH)
          && !lookupMaterialized
        ) {
          await mkdir(join(vaultRoot, "derived", "captures"), {
            recursive: true,
          });
          await writeFile(lookupPath, lazyLookupBytes);
          lookupMaterialized = true;
        }
        return {
          materializedArtifactPaths: new Set(relativePaths.map(ref => `vault:${ref}`)),
          missingArtifactPaths: new Map(),
        };
      });

      const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
        request.action === "preflight_set_chat_avatar"
          ? {
              action: "preflight_set_chat_avatar",
              result: { status: "ok" },
            }
          : {
              action: "set_chat_avatar",
              result: { status: "requested" },
            });
      const fetchImpl = vi.fn(async () =>
        jsonResponse({
          data: [{ b64_json: Buffer.from(webpBytes).toString("base64") }],
          usage: {
            input_tokens: 4,
            output_tokens: 6,
            total_tokens: 10,
          },
        }, {
          headers: {
            "x-request-id": "req_group_avatar_image",
          },
        }));
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async () => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: SIGNED_PRIVATE_IMAGE_URL,
      }));
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        alt: "Our generated avatar",
        avatarSource: "generate",
        prompt: "A clean square badge for our group",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const nextUsageOrdinal = vi.fn(() => 7);
      let retentionWakeAt: string | null = null;
      const result = await executeMurphDynamicToolRequest({
        env: {
          OPENAI_API_KEY: "openai-test-key",
        },
        fetchImpl,
        hostedToolContext: createGroupHostedToolContext({
          groupRequest,
          persistGeneratedImageCapture: async (write, metadata) => {
            retentionWakeAt = metadata.retentionWakeAt;
            return await write();
          },
          privateImageUrlPublish,
        }),
        nextUsageOrdinal,
        materializeWorkspaceArtifacts,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(nextUsageOrdinal).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(retentionWakeAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(materializeWorkspaceArtifacts.mock.calls[0]?.[0]).toEqual([
        CAPTURE_LOOKUP_INDEX_PATH,
      ]);
      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toMatchObject({
        action: "set_chat_avatar",
        generatedImage: {
          savedCaptureId: expect.any(String),
          savedImageRef: expect.stringMatching(/^raw\/captures\//u),
        },
        result: { status: "requested" },
      });
      expect(JSON.stringify(readGroupToolPayload(result))).not.toContain(
        "murph-hosted.cobuildwithus.workers.dev",
      );
      expect(privateImageUrlPublish.mock.calls[0]?.[0]).toEqual({
        bytes: expect.any(Uint8Array),
        contentType: "image/webp",
      });
      expect(groupRequest).toHaveBeenNthCalledWith(
        2,
        { action: "set_chat_avatar", groupChatIconUrl: SIGNED_PRIVATE_IMAGE_URL },
      );
      expect(result.usageDraft).toMatchObject({ providerRequestOrdinal: 7 });

      const savedImageRef = generatedImageRefFromPayload(
        readGroupToolPayload(result),
      );
      const restoredLookup = JSON.parse(
        await readFile(lookupPath, "utf8"),
      ) as { entries: Record<string, { retiredAt?: string }> };
      expect(Object.keys(restoredLookup.entries)).toHaveLength(3);
      expect(Object.values(restoredLookup.entries).filter(
        (entry) => entry.retiredAt !== undefined,
      )).toHaveLength(1);
      await expect(findCaptureByLookup({
        lookupKey: "generated:legacy-retired",
        vaultRoot,
      })).resolves.toMatchObject({
        eventId: retiredExisting.event.id,
        status: "deleted",
      });
      await expect(findCaptureByLookup({
        lookupKey: "generated:legacy-live",
        vaultRoot,
      })).resolves.toMatchObject({
        eventId: liveExisting.event.id,
        status: "live",
      });
      await expect(runGeneratedImageCaptureRetention({
        now: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
        vaultRoot,
      })).resolves.toMatchObject({
        blockedCaptureCount: 0,
        retiredCaptureCount: 2,
      });
      await expect(readFile(join(vaultRoot, savedImageRef), "utf8"))
        .resolves.toContain("generated_image_retention");
      expect(groupRequest).toHaveBeenCalledTimes(2);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("reuses a saved generated group avatar across RPC request id retries", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-retry-"));
    try {
      await initializeVault({ vaultRoot });

      const groupRequest = vi.fn<GroupToolRequest>(async (request) =>
        request.action === "preflight_set_chat_avatar"
          ? {
              action: "preflight_set_chat_avatar",
              result: { status: "ok" },
            }
          : {
              action: "set_chat_avatar",
              result: { status: "requested" },
            });
      const fetchImpl = vi.fn(async () =>
        jsonResponse({
          data: [{ b64_json: Buffer.from(webpBytes).toString("base64") }],
          usage: {
            input_tokens: 4,
            output_tokens: 6,
            total_tokens: 10,
          },
        }));
      const privateImageUrlPublish = vi.fn<
        AssistantHostedPrivateImageUrlPublisher["publishPrivateImageUrl"]
      >(async () => ({
        expiresAt: "2033-05-18T03:33:20.000Z",
        url: SIGNED_PRIVATE_IMAGE_URL,
      }));
      const args = {
        action: "set_chat_avatar",
        alt: "Our retried generated avatar",
        avatarSource: "generate",
        prompt: "A clean square retry badge for our group",
      };
      const firstRequest = readMurphDynamicToolRequest(groupToolCall(args, {
        callId: "call_stable_group_avatar",
        id: 200,
      }));
      const secondRequest = readMurphDynamicToolRequest(groupToolCall(args, {
        callId: "call_stable_group_avatar",
        id: 201,
      }));
      if (
        !firstRequest ||
        !secondRequest ||
        firstRequest.kind !== "group" ||
        secondRequest.kind !== "group"
      ) {
        throw new Error("Expected group requests.");
      }
      expect(firstRequest).toMatchObject({
        kind: "group",
        toolCallId: "call_stable_group_avatar",
      });

      let usageOrdinal = 7;
      const first = await executeMurphDynamicToolRequest({
        env: {
          OPENAI_API_KEY: "openai-test-key",
        },
        fetchImpl,
        hostedToolContext: createGroupHostedToolContext({
          groupRequest,
          privateImageUrlPublish,
        }),
        nextUsageOrdinal: () => usageOrdinal++,
        progressDelivery: null,
        request: firstRequest,
        vaultRoot,
      });

      expect(first.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(first)).toMatchObject({
        action: "set_chat_avatar",
        generatedImage: {
          savedImageRef: expect.stringMatching(/^raw\/captures\//u),
        },
        result: { status: "requested" },
      });
      expect(fetchImpl).toHaveBeenCalledOnce();

      const second = await executeMurphDynamicToolRequest({
        env: {
          OPENAI_API_KEY: "openai-test-key",
        },
        fetchImpl,
        hostedToolContext: createGroupHostedToolContext({
          groupRequest,
          privateImageUrlPublish,
        }),
        nextUsageOrdinal: () => usageOrdinal++,
        progressDelivery: null,
        request: secondRequest,
        vaultRoot,
      });

      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(second.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(second)).toMatchObject({
        action: "set_chat_avatar",
        generatedImage: {
          savedImageRef: expect.stringMatching(/^raw\/captures\//u),
        },
        result: { status: "requested" },
      });
      expect(groupRequest).toHaveBeenCalledTimes(4);
      expect(privateImageUrlPublish).toHaveBeenCalledTimes(2);
      expect(second).not.toHaveProperty("usageDraft");
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("does not upload a user-sent avatar image when group avatar preflight fails", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-"));
    try {
      await mkdir(join(vaultRoot, "raw", "inbox"), { recursive: true });
      await writeFile(
        join(vaultRoot, "raw", "inbox", "avatar.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        ),
      );

      const groupRequest = vi.fn<GroupToolRequest>(async () => ({
        action: "preflight_set_chat_avatar",
        result: {
          status: "unavailable",
          unavailableReason: "linq_thread_unavailable",
        },
      }));
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        avatarSource: "image_ref",
        imageRef: "raw/inbox/avatar.png",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({ groupRequest }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toEqual({
        action: "set_chat_avatar",
        result: {
          status: "unavailable",
          unavailableReason: "linq_thread_unavailable",
        },
      });
      expect(groupRequest).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("reports structured avatar unavailability when preflight is rejected by the host", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "assistant-codex-group-avatar-"));
    try {
      await mkdir(join(vaultRoot, "raw", "inbox"), { recursive: true });
      await writeFile(
        join(vaultRoot, "raw", "inbox", "avatar.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        ),
      );

      const groupRequest = vi.fn<GroupToolRequest>(async () => {
        throw new Error("unsupported group tool action");
      });
      const request = readMurphDynamicToolRequest(groupToolCall({
        action: "set_chat_avatar",
        avatarSource: "image_ref",
        imageRef: "raw/inbox/avatar.png",
      }));
      if (!request || request.kind !== "group") {
        throw new Error("Expected group request.");
      }

      const result = await executeMurphDynamicToolRequest({
        env: {},
        fetchImpl: fetch,
        hostedToolContext: createGroupHostedToolContext({ groupRequest }),
        nextUsageOrdinal: () => 1,
        progressDelivery: null,
        request,
        vaultRoot,
      });

      expect(result.rpcResult.success).toBe(true);
      expect(readGroupToolPayload(result)).toEqual({
        action: "set_chat_avatar",
        result: {
          status: "unavailable",
          unavailableReason: "group_avatar_preflight_unavailable",
        },
      });
      expect(groupRequest).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });
});

describe("murph.group email actions", () => {
  it.each(["labels", "participant", "member", "handles"] as const)(
    "merges email batches with %s changes while preserving authority", async (change) => {
      const vaultRoot = await mkdtemp(join(tmpdir(), "group-email-label-batches-"));
      try {
        await initializeVault({ vaultRoot });
        const scopes = [
          { projectionKind: "steps-days.v0" as const },
          { projectionKind: "sleep-times.v0" as const },
          { projectionKind: "deep-sleep-sources-days.v1" as const },
          { projectionKind: "workouts.v0" as const },
        ];
        const authority = { automationId: "automation_report", occurrenceAt: "2026-08-10T13:00:00.000Z" };
        const groupRequest = vi.fn<GroupToolRequest>(async () => ({
          action: "prepare_email", result: {
            status: "ok", authorizationProof: "a".repeat(64), groupId: "group_report",
            missingEmailParticipants: [],
            participants: ["a", "b"].map((id) => ({
              memberId: `member_${id}`, hasEmail: true,
              authorizedShares: scopes.map((scope) => ({
                projectionScopeKey: scope.projectionKind, shareId: `share_${id}_${scope.projectionKind}`,
              })),
            })),
          },
        }));
        const groupSharedReadRequest = vi.fn<GroupSharedReadRequest>(async ({ projectionScopes }) => {
          const sparse = projectionScopes.length === 1;
          return { status: "ok", requestedProjectionScopeKeys: projectionScopes.map((scope) => scope.projectionKind),
            members: ["a", "b"].map((id, index) => {
              const row = sharedEmailMember({ memberId: `member_${id}`, participantId: `participant_${id}`,
                values: { steps: 8400 + index, workouts: 0 } });
              return { ...row,
                displayName: sparse ? ["Participant FE225EF08E25", "Cedar"][index]! : ["Cedar", "Rowan"][index]!,
                participantId: sparse && change === "participant" ? `changed_${id}` : row.participantId,
                memberId: sparse && change === "member" ? `changed_${id}` : row.memberId,
                currentTurnHandles: sparse && change === "handles" ? ["+12125550123"] : [],
                projections: row.projections.filter((projection) =>
                  projectionScopes.some((scope) => scope.projectionKind === projection.projectionScopeKey)
                ).map((projection) => sparse
                  ? { ...projection, dataStatus: "missing" as const, records: [] } : projection),
              };
            }),
          };
        });
        const effect = createAssistantGroupEmailOutboxTool({
          authority, groupTool: { request: groupRequest },
          sessionId: "session_report", turnId: "turn_report", vault: vaultRoot,
        });
        const closeCapability = vi.fn(() => effect.closeCapability());
        const context = { ...createGroupHostedToolContext({
          currentScheduledAutomationAuthority: () => authority, groupSharedReadRequest,
        }), groupEmailEffect: effect, closeGroupEmailCapability: closeCapability };
        const request = readMurphDynamicToolRequest(groupToolCall({
          action: "read_shared", audience: "group_email", projectionScopes: scopes,
        }));
        if (!request) throw new Error("Expected email preparation request.");
        const result = await executeMurphDynamicToolRequest({
          env: {}, fetchImpl: fetch, hostedToolContext: context,
          nextUsageOrdinal: () => 1, progressDelivery: null, request, vaultRoot,
        });
        expect(groupSharedReadRequest).toHaveBeenCalledTimes(2);
        expect(readGroupToolPayload(result)).toMatchObject({
          result: { status: change === "labels" ? "ok" : "unavailable" },
        });
        if (change === "labels") {
          expect(readGroupToolPayload(result)).toMatchObject({ result: {
            status: "ok", requestedProjectionScopeKeys: scopes.map((scope) => scope.projectionKind),
            members: ["Cedar", "Rowan"].map((displayName) => ({
              displayName, projections: {
                "steps-days.v0": { status: "available" },
                "sleep-times.v0": { status: "available" },
                "deep-sleep-sources-days.v1": { status: "available" },
                "workouts.v0": { status: "missing" },
              },
            })),
          } });
          expect(closeCapability).not.toHaveBeenCalled();
        } else {
          expect(closeCapability).toHaveBeenCalledOnce();
        }
        const sent = await effect.request({ action: "send_email", subject: "Report",
          text: "Weekly report", html: "<p>Weekly report</p>" });
        expect(sent).toMatchObject({ result: { status: change === "labels" ? "accepted" : "unavailable" } });
        expect(await listAssistantOutboxIntents(vaultRoot)).toHaveLength(change === "labels" ? 1 : 0);
      } finally {
        await rm(vaultRoot, { recursive: true, force: true });
      }
    },
  );

  it("parses email preparation as an audience-bound shared read", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      audience: "group_email",
      projectionScopes: [
        { projectionKind: "steps-days.v0" },
        { projectionKind: "sleep-times.v0" },
        { projectionKind: "hrv-days.v0" },
        { projectionKind: "workouts.v0" },
      ],
    }))).toEqual({
      kind: "group",
      request: {
        action: "read_shared",
        audience: "group_email",
        projectionScopes: [
          { projectionKind: "steps-days.v0" },
          { projectionKind: "sleep-times.v0" },
          { projectionKind: "hrv-days.v0" },
          { projectionKind: "workouts.v0" },
        ],
      },
      toolCallId: "call-test",
    });
  });

  it("parses a recipient-free durable group email effect", () => {
    expect(readMurphDynamicToolRequest(groupToolCall({
      action: "send_email",
      html: "<p>Weekly update</p>",
      subject: "Weekly update",
      text: "Weekly update",
    }))).toEqual({
      kind: "group",
      request: {
        action: "send_email",
        html: "<p>Weekly update</p>",
        subject: "Weekly update",
        text: "Weekly update",
      },
      toolCallId: "call-test",
    });
  });

  it("reports skipped email recipients to the model only as a count", async () => {
    const sendResult = {
      participantCount: 4,
      skippedNoEmailMemberIds: ["member_without_email_a", "member_without_email_b"],
      status: "sent" as const,
    };
    const recordGroupEmailSendResult = vi.fn();
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "send_email",
      html: "<p>Weekly update</p>",
      subject: "Weekly update",
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: {
        ...createGroupHostedToolContext({
          groupEmailRequest: async () => ({ action: "send_email", result: sendResult }),
        }),
        recordGroupEmailSendResult,
      },
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual({
      action: "send_email",
      result: { missingVerifiedEmailCount: 2, participantCount: 4, status: "sent" },
    });
    // The private diagnostics recorder still gets the exact ids.
    expect(recordGroupEmailSendResult).toHaveBeenCalledWith({
      action: "send_email",
      result: sendResult,
    });
  });

  it("uses ordinary reporting reads for email-eligible members and their exact plain metric grants", async () => {
    const requestedScopes = [
      { projectionKind: "steps-days.v0" as const },
      { projectionKind: "sleep-times.v0" as const },
      { projectionKind: "deep-sleep-sources-days.v1" as const },
    ];
    const groupEmailRequest = vi.fn<GroupEmailEffectRequest>(async (request) => {
      if (request.action !== "prepare_email") {
        throw new Error("Expected group email preparation.");
      }
      return {
        action: "prepare_email",
        result: {
          authorizationProof: "authorization-proof-hidden",
          groupId: "group-id-hidden",
          missingEmailParticipants: [{
            authorizedShares: [{
              projectionScopeKey: "steps-days.v0",
              shareId: "share-missing-email-hidden",
            }],
            hasEmail: false,
            memberId: "member_missing_email",
          }],
          participants: [
            {
              authorizedShares: [
                {
                  projectionScopeKey: "steps-days.v0",
                  shareId: "share-eligible-steps-hidden",
                },
                {
                  projectionScopeKey: "sleep-times.v0",
                  shareId: "share-eligible-sleep-hidden",
                },
                {
                  projectionScopeKey: "deep-sleep-sources-days.v1",
                  shareId: "share-eligible-deep-sleep-hidden",
                },
              ],
              hasEmail: true,
              memberId: "member_eligible",
            },
            {
              authorizedShares: [{
                projectionScopeKey: "steps-days.v0",
                shareId: "share-missing-email-hidden",
              }],
              hasEmail: false,
              memberId: "member_missing_email",
            },
            {
              authorizedShares: [{
                projectionScopeKey: "steps-days.v0",
                shareId: "share-partial-steps-hidden",
              }],
              hasEmail: true,
              memberId: "member_partial_scope",
            },
          ],
          status: "ok",
        },
      };
    });
    const groupSharedReadRequest = vi.fn<GroupSharedReadRequest>(async () => ({
      members: [
        sharedEmailMember({
          memberId: "member_eligible",
          participantId: "participant_eligible",
          values: { steps: 8_400, workouts: 2 },
        }),
        sharedEmailMember({
          memberId: "member_missing_email",
          participantId: "participant_missing_email",
          values: { steps: 7_200, workouts: 1 },
        }),
        sharedEmailMember({
          memberId: "member_partial_scope",
          participantId: "participant_partial_scope",
          values: { steps: 9_100, workouts: 3 },
        }),
      ],
      requestedProjectionScopeKeys: [
        "steps-days.v0",
        "sleep-times.v0",
        "deep-sleep-sources-days.v1",
      ],
      status: "ok",
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      audience: "group_email",
      projectionScopes: requestedScopes,
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group email shared-read request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentScheduledAutomationAuthority: () => ({
          automationId: "automation-weekly-update",
          occurrenceAt: "2026-08-10T13:00:00.000Z",
        }),
        groupEmailRequest,
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(groupEmailRequest).toHaveBeenCalledWith({
      action: "prepare_email",
      projectionScopes: requestedScopes,
    });
    expect(groupSharedReadRequest).toHaveBeenCalledExactlyOnceWith({
      projectionScopes: requestedScopes,
    });
    expect(result.rpcResult.success).toBe(true);
    expect(readGroupToolPayload(result)).toEqual({
      action: "read_shared",
      audience: "group_email",
      result: {
        members: [
          {
            participantId: "participant_eligible",
            projections: {
              "deep-sleep-sources-days.v1": {
                grantedAt: "2026-08-01T12:00:00.000Z",
                records: [
                  {
                    date: "2026-08-09",
                    recordedAt: "2026-08-09T06:58:00.000Z",
                    source: "fitbit",
                    value: 64,
                  },
                  {
                    date: "2026-08-09",
                    recordedAt: "2026-08-09T07:01:00.000Z",
                    source: "Garmin",
                    value: 88,
                  },
                ],
                status: "available",
                unit: "minutes",
              },
              "sleep-times.v0": {
                grantedAt: "2026-08-01T12:00:00.000Z",
                records: [{
                  date: "2026-08-09",
                  sleepEndAt: "2026-08-09T07:00:00.000Z",
                  sleepStartAt: "2026-08-09T00:00:00.000Z",
                  source: "Garmin",
                }],
                status: "available",
              },
              "steps-days.v0": {
                grantedAt: "2026-08-01T12:00:00.000Z",
                records: [
                  { date: "2026-08-09", source: "Garmin", value: 8_400 },
                  { date: "2026-08-09", source: "Apple Health", value: 7_900 },
                ],
                status: "available",
                unit: "count",
              },
            },
          },
          {
            participantId: "participant_partial_scope",
            projections: {
              "steps-days.v0": {
                grantedAt: "2026-08-01T12:00:00.000Z",
                records: [
                  expect.objectContaining({ source: "Garmin", value: 9_100 }),
                  expect.objectContaining({ source: "Apple Health", value: 8_600 }),
                ],
                status: "available",
                unit: "count",
              },
            },
          },
        ],
        missingVerifiedEmailCount: 1,
        recipientCount: 2,
        referenceAt: "2026-08-10T13:00:00.000Z",
        requestedProjectionScopeKeys: [
          "steps-days.v0",
          "sleep-times.v0",
          "deep-sleep-sources-days.v1",
        ],
        status: "ok",
      },
    });
    const modelText = JSON.stringify(readGroupToolPayload(result));
    for (const hidden of [
      "authorization-proof-hidden",
      "group-id-hidden",
      "member_eligible",
      "member_missing_email",
      "member_partial_scope",
      "share-eligible-steps-hidden",
      "share-eligible-sleep-hidden",
      "share-eligible-deep-sleep-hidden",
      "share-missing-email-hidden",
      "share-partial-steps-hidden",
      "participant_missing_email",
      "workouts.v0",
    ]) {
      expect(modelText).not.toContain(hidden);
    }
  });

  it("keeps thirteen workouts from each of eight sources in group-email reads", async () => {
    const projectionScope = { projectionKind: "workouts.v0" as const };
    const groupEmailRequest = vi.fn<GroupEmailEffectRequest>(async (request) => {
      if (request.action !== "prepare_email") {
        throw new Error("Expected group email preparation.");
      }
      return {
        action: "prepare_email",
        result: {
          authorizationProof: "authorization-proof-hidden",
          groupId: "group-id-hidden",
          missingEmailParticipants: [],
          participants: [{
            authorizedShares: [{
              projectionScopeKey: "workouts.v0",
              shareId: "share-workouts-hidden",
            }],
            hasEmail: true,
            memberId: "member_maximum_workouts_email",
          }],
          status: "ok",
        },
      };
    });
    const groupSharedReadRequest = vi.fn<GroupSharedReadRequest>(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_maximum_workouts_email",
        participantId: "participant_maximum_workouts_email",
        projections: [{
          dataStatus: "available" as const,
          grantedAt: "2026-07-18T12:00:00.000Z",
          grantStatus: "granted" as const,
          projectionScope,
          projectionScopeKey: "workouts.v0",
          records: maximumSourceTaggedWorkoutRecords(),
        }],
      }],
      requestedProjectionScopeKeys: ["workouts.v0"],
      status: "ok",
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      audience: "group_email",
      projectionScopes: [projectionScope],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group email shared-read request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentScheduledAutomationAuthority: () => ({
          automationId: "automation-maximum-workouts-update",
          occurrenceAt: "2026-07-18T13:00:00.000Z",
        }),
        groupEmailRequest,
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    const payload = readGroupToolPayload(result);
    expect(payload).toMatchObject({
      action: "read_shared",
      audience: "group_email",
      result: {
        recipientCount: 1,
        status: "ok",
      },
    });
    const projection = readFirstProjection(payload);
    const workouts = projection.days?.["2026-07-18"];
    expect(workouts).toHaveLength(
      HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES
        * HOSTED_VAULT_SHARE_WORKOUTS_MAX_PER_DAY,
    );
    const serialized = JSON.stringify(payload);
    for (
      let sourceIndex = 0;
      sourceIndex < HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES;
      sourceIndex += 1
    ) {
      expect(serialized.match(new RegExp(
        `"source":"source-${sourceIndex}"`,
        "gu",
      ))).toHaveLength(HOSTED_VAULT_SHARE_WORKOUTS_MAX_PER_DAY);
    }
    expect(serialized).not.toContain("authorization-proof-hidden");
    expect(serialized).not.toContain("member_maximum_workouts_email");
    expect(serialized).not.toContain("share-workouts-hidden");
  });

  it("keeps the escaped maximum heart-rate-zone source set in group-email reads", async () => {
    const projectionScope = {
      projectionKind: "heart-rate-zones-days.v0" as const,
    };
    const records = maximumEscapedHeartRateZoneRecords();
    const groupEmailRequest = vi.fn<GroupEmailEffectRequest>(async (request) => {
      if (request.action !== "prepare_email") {
        throw new Error("Expected group email preparation.");
      }
      return {
        action: "prepare_email",
        result: {
          authorizationProof: "authorization-proof-hidden",
          groupId: "group-id-hidden",
          missingEmailParticipants: [],
          participants: [{
            authorizedShares: [{
              projectionScopeKey: "heart-rate-zones-days.v0",
              shareId: "share-heart-rate-zones-hidden",
            }],
            hasEmail: true,
            memberId: "member_heart_rate_zones_email",
          }],
          status: "ok",
        },
      };
    });
    const groupSharedReadRequest = vi.fn<GroupSharedReadRequest>(async () => ({
      members: [{
        currentTurnHandles: [],
        displayName: null,
        memberId: "member_heart_rate_zones_email",
        participantId: "participant_heart_rate_zones_email",
        projections: [{
          dataStatus: "available" as const,
          grantedAt: "2026-07-25T12:00:00.000Z",
          grantStatus: "granted" as const,
          projectionScope,
          projectionScopeKey: "heart-rate-zones-days.v0",
          records,
        }],
      }],
      requestedProjectionScopeKeys: ["heart-rate-zones-days.v0"],
      status: "ok",
    }));
    const request = readMurphDynamicToolRequest(groupToolCall({
      action: "read_shared",
      audience: "group_email",
      projectionScopes: [projectionScope],
    }));
    if (!request || request.kind !== "group") {
      throw new Error("Expected group email shared-read request.");
    }

    const result = await executeMurphDynamicToolRequest({
      env: {},
      fetchImpl: fetch,
      hostedToolContext: createGroupHostedToolContext({
        currentScheduledAutomationAuthority: () => ({
          automationId: "automation-heart-rate-zones-update",
          occurrenceAt: "2026-07-25T13:00:00.000Z",
        }),
        groupEmailRequest,
        groupSharedReadRequest,
        groupToolAvailable: false,
      }),
      nextUsageOrdinal: () => 1,
      progressDelivery: null,
      request,
      vaultRoot: null,
    });

    expect(result.rpcResult.success).toBe(true);
    const payload = readGroupToolPayload(result);
    expect(payload).toMatchObject({
      action: "read_shared",
      audience: "group_email",
      result: {
        members: [{
          participantId: "participant_heart_rate_zones_email",
          projections: {
            "heart-rate-zones-days.v0": {
              grantedAt: "2026-07-25T12:00:00.000Z",
              records: expect.any(Array),
              status: "available",
            },
          },
        }],
        recipientCount: 1,
        status: "ok",
      },
    });
    const modelText = JSON.stringify(payload);
    expect(modelText.match(/"source":/gu)).toHaveLength(56);
    expect(modelText).not.toContain('"recordKey"');
    expect(modelText.match(/"zone":/gu)).toHaveLength(
      56 * HOSTED_VAULT_SHARE_HEART_RATE_ZONES_MAX_PER_DAY,
    );
    expect(modelText).not.toContain("omittedParticipantIds");
    expect(modelText).not.toContain("sourceRevision");
    expect(modelText).not.toContain("authorization-proof-hidden");
    expect(modelText.length).toBeGreaterThan(200 * 1024);
    expect(modelText.length).toBeLessThanOrEqual(
      ASSISTANT_HOSTED_GROUP_SHARED_READ_MAX_RESULT_CODE_UNITS,
    );
  });
});

function sharedEmailMember(input: {
  memberId: string;
  participantId: string;
  values: { steps: number; workouts: number };
}) {
  return {
    currentTurnHandles: [],
    displayName: null,
    memberId: input.memberId,
    participantId: input.participantId,
    projections: [
      {
        dataStatus: "available" as const,
        grantedAt: "2026-08-01T12:00:00.000Z",
        grantStatus: "granted" as const,
        projectionScope: {
          projectionKind: "deep-sleep-sources-days.v1" as const,
        },
        projectionScopeKey: "deep-sleep-sources-days.v1",
        records: [
          {
            data: {
              date: "2026-08-09",
              metricKey: "deep-sleep-minutes" as const,
              recordedAt: "2026-08-09T06:58:00.000Z",
              unit: "minutes",
              value: 64,
            },
            occurredAt: "2026-08-09T00:00:00.000Z",
            recordKey: "2026-08-09.fitbit",
            source: { label: "fitbit", source: "fitbit" },
          },
          {
            data: {
              date: "2026-08-09",
              metricKey: "deep-sleep-minutes" as const,
              recordedAt: "2026-08-09T07:01:00.000Z",
              unit: "minutes",
              value: 88,
            },
            occurredAt: "2026-08-09T00:00:00.000Z",
            recordKey: "2026-08-09.garmin",
            source: { label: "Garmin", source: "garmin" },
          },
        ],
      },
      {
        dataStatus: "available" as const,
        grantedAt: "2026-08-01T12:00:00.000Z",
        grantStatus: "granted" as const,
        projectionScope: { projectionKind: "steps-days.v0" as const },
        projectionScopeKey: "steps-days.v0",
        records: [
          {
            data: {
              date: "2026-08-09",
              metricKey: "steps" as const,
              unit: "count",
              value: input.values.steps,
            },
            occurredAt: "2026-08-09T00:00:00.000Z",
            recordKey: "2026-08-09.garmin",
            source: { label: "Garmin", source: "garmin" },
          },
          {
            data: {
              date: "2026-08-09",
              metricKey: "steps" as const,
              unit: "count",
              value: input.values.steps - 500,
            },
            occurredAt: "2026-08-09T00:00:00.000Z",
            recordKey: "2026-08-09.apple-health-kit",
            source: { label: "Apple Health", source: "apple-health-kit" },
          },
        ],
      },
      {
        dataStatus: "available" as const,
        grantedAt: "2026-08-01T12:00:00.000Z",
        grantStatus: "granted" as const,
        projectionScope: { projectionKind: "sleep-times.v0" as const },
        projectionScopeKey: "sleep-times.v0",
        records: [{
          data: {
            date: "2026-08-09",
            sleepEndAt: "2026-08-09T07:00:00.000Z",
            sleepStartAt: "2026-08-09T00:00:00.000Z",
          },
          occurredAt: "2026-08-09T07:00:00.000Z",
          recordKey: "2026-08-09.garmin",
          source: { label: "Garmin", source: "garmin" },
        }],
      },
      {
        dataStatus: "available" as const,
        grantedAt: "2026-08-01T12:00:00.000Z",
        grantStatus: "granted" as const,
        projectionScope: { projectionKind: "workouts.v0" as const },
        projectionScopeKey: "workouts.v0",
        records: [{
          data: {
            calendarClosedThroughDate: "2026-08-09",
            date: "2026-08-09",
            timeSemantics: "canonical-event-zone-or-vault-zone.v0" as const,
            workouts: Array.from(
              { length: input.values.workouts },
              () => ({
                kind: "running",
                minutes: 30,
                source: { label: "Garmin", source: "garmin" },
                startLocalMs: 64_800_000,
              }),
            ),
          },
          occurredAt: "2026-08-09T18:00:00.000Z",
          recordKey: "2026-08-09",
        }],
      },
    ],
  };
}

function createGroupHostedToolContext(input: {
  currentScheduledAutomationAuthority?:
    AssistantHostedToolContext["currentScheduledAutomationAuthority"];
  currentHostedDeliveryContext?:
    AssistantHostedToolContext["currentHostedDeliveryContext"];
  currentInvocationScope?: AssistantHostedToolContext["currentInvocationScope"];
  currentUserActionScope?: AssistantHostedToolContext["currentUserActionScope"];
  directAttachmentRouteStatus?: NonNullable<
    AssistantHostedToolContext["groupTool"]
  >["directAttachmentRouteStatus"];
  groupPermissionOfferRequest?: GroupPermissionOfferRequest;
  groupEmailRequest?: GroupEmailEffectRequest;
  groupSharedReadRequest?: GroupSharedReadRequest;
  groupRequest?: GroupToolRequest;
  groupToolAvailable?: boolean;
  privateImageUrlPublish?: AssistantHostedPrivateImageUrlPublisher[
    "publishPrivateImageUrl"
  ];
  persistGeneratedImageCapture?: NonNullable<
    AssistantHostedToolContext["persistGeneratedImageCapture"]
  >;
  verifyGeneratedImageDelivery?: NonNullable<
    AssistantHostedToolContext["verifyGeneratedImageDelivery"]
  >;
} = {}): AssistantHostedToolContext {
  const currentUserActionScope = input.currentUserActionScope ?? (() => null);
  const context = {
    connectedApps: null,
    computerToolsAvailable: false,
    currentHostedDeliveryContext:
      input.currentHostedDeliveryContext ?? (() => null),
    currentHostedMailboxItemIds: () => [],
    currentInvocationScope: input.currentInvocationScope ?? (() => {
      const scope = currentUserActionScope();
      const assistantInputId = scope?.acceptedInputIds.at(-1) ?? null;
      return scope && assistantInputId
        ? {
            conversationScope: scope.conversationScope,
            origin: {
              assistantInputId,
              kind: "accepted_input" as const,
              sessionId: scope.originSessionId,
            },
          }
        : null;
    }),
    currentUserActionScope,
    currentScheduledAutomationAuthority:
      input.currentScheduledAutomationAuthority ?? (() => null),
    familyPlanTool: null,
    groupPermissionOfferTool: input.groupPermissionOfferRequest
      ? { request: input.groupPermissionOfferRequest }
      : null,
    groupSharedReader: input.groupSharedReadRequest
      ? { request: input.groupSharedReadRequest }
      : null,
    groupTool: input.groupToolAvailable === false
      ? null
      : {
          request: input.groupRequest ?? (async () => ({
            action: "read_current" as const,
            result: { group: null, status: "none" as const },
          })),
          ...(input.directAttachmentRouteStatus
            ? { directAttachmentRouteStatus: input.directAttachmentRouteStatus }
            : {}),
        },
    groupEmailEffect: input.groupEmailRequest
      ? { request: input.groupEmailRequest }
      : null,
    phoneCalls: null,
    persistGeneratedImageCapture:
      input.persistGeneratedImageCapture ?? (async (write) => await write()),
    privateImageUrlPublisher: input.privateImageUrlPublish
      ? { publishPrivateImageUrl: input.privateImageUrlPublish }
      : null,
    verifyGeneratedImageDelivery: input.verifyGeneratedImageDelivery,
    sendVaultFile: async () => {
      throw new Error("Vault-file sending is unavailable for this test.");
    },
    vaultFileSendAvailable: false,
  };
  return context as AssistantHostedToolContext;
}

function readGroupToolPayload(
  result: Awaited<ReturnType<typeof executeMurphDynamicToolRequest>>,
): unknown {
  const item = result.rpcResult.contentItems[0];
  if (!item || item.type !== "inputText") {
    throw new Error("Expected text tool payload.");
  }
  return JSON.parse(item.text);
}

interface ReadSharedProjectionShape {
  calendarClosedThroughDate?: string;
  days?: Record<string, unknown>;
  status?: string;
  kinds?: string[];
  records?: { data: Record<string, unknown> }[];
  timeSemantics?: string;
}

function readFirstProjection(payload: unknown): ReadSharedProjectionShape {
  const projections = JSON.parse(JSON.stringify(payload))
    ?.result?.members?.[0]?.projections;
  const projection = projections === undefined
    ? undefined
    : Object.values(projections)[0];
  if (!projection) {
    throw new Error("Expected a read_shared payload with one projection.");
  }
  return projection;
}

function generatedImageRefFromPayload(payload: unknown): string {
  if (!payload || typeof payload !== "object" || !("generatedImage" in payload)) {
    throw new Error("Expected generated image payload.");
  }
  const generatedImage = payload.generatedImage;
  if (
    !generatedImage ||
    typeof generatedImage !== "object" ||
    !("savedImageRef" in generatedImage) ||
    typeof generatedImage.savedImageRef !== "string"
  ) {
    throw new Error("Expected generated image ref.");
  }
  return generatedImage.savedImageRef;
}

function jsonResponse(
  body: unknown,
  init: ResponseInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    status: init.status ?? 200,
  });
}

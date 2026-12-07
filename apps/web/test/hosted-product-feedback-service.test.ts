import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_PRODUCT_FEEDBACK_SUMMARY_MAX_LENGTH, HOSTED_ROLEPLAY_REVIEW_SUMMARY, type HostedProductFeedbackKind } from "@murphai/hosted-execution/runtime-control";

const prismaMocks = vi.hoisted(() => ({
  createMany: vi.fn(),
  findThreadContainer: vi.fn(),
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: () => ({
    hostedProductFeedback: {
      createMany: prismaMocks.createMany,
    },
    hostedThreadContainer: {
      findUnique: prismaMocks.findThreadContainer,
    },
  }),
}));

import { HostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import {
  normalizeHostedProductFeedback,
  recordHostedProductFeedback,
} from "@/src/lib/hosted-execution/product-feedback";

describe("recordHostedProductFeedback", () => {
  beforeEach(() => {
    prismaMocks.createMany.mockReset();
    prismaMocks.findThreadContainer.mockReset().mockResolvedValue(null);
  });

  it("accepts only a fixed review marker bound to a person", async () => {
    const feedback = makeFeedback({
      kind: "moderation_review", summary: HOSTED_ROLEPLAY_REVIEW_SUMMARY, relatedChangelogItemIds: [],
    });
    const memberId = "synthetic-private-account";
    const error = { code: "HOSTED_PRODUCT_FEEDBACK_REJECTED" };
    await expect(recordHostedProductFeedback({ feedback })).rejects.toMatchObject(error);
    await expect(recordHostedProductFeedback({
      memberId, feedback: { ...feedback, summary: "An untrusted explanation" },
    })).rejects.toMatchObject(error);
    await expect(recordHostedProductFeedback({
      memberId, feedback: { ...feedback, relatedChangelogItemIds: ["example"] },
    })).rejects.toMatchObject(error);
    prismaMocks.findThreadContainer.mockResolvedValueOnce({ memberId });
    await expect(recordHostedProductFeedback({ memberId, feedback })).rejects.toMatchObject(error);
    expect(prismaMocks.createMany).not.toHaveBeenCalled();
    prismaMocks.createMany.mockResolvedValue({ count: 1 });
    await expect(recordHostedProductFeedback({ memberId, feedback })).resolves.toMatchObject({ recorded: true });
    expect(prismaMocks.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ id: expect.any(String), memberId, kind: "moderation_review",
        summary: HOSTED_ROLEPLAY_REVIEW_SUMMARY, relatedChangelogItemIdsJson: [] }],
      skipDuplicates: true,
    });
  });

  it("keeps weekly usage audits anonymous even with a bound member", async () => {
    prismaMocks.createMany.mockResolvedValue({ count: 1 });
    const result = await recordHostedProductFeedback({
      memberId: "synthetic-member",
      env: { HOSTED_APP_SESSION_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url") },
      feedback: makeFeedback({ kind: "feature_request", relatedChangelogItemIds: [],
        summary: "Usage optimization audit: Repeated large tool outputs increased context cost." }),
    });
    expect(result.recorded).toBe(true);
    expect(prismaMocks.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ memberId: null, kind: "feature_request" })],
    }));
  });

  it("dedupes weekly audits with a server-keyed member-bound id and fails closed without the key", async () => {
    const stored = new Set<string>();
    prismaMocks.createMany.mockImplementation(async ({ data }: { data: Array<{ id: string }> }) => {
      const id = data[0]!.id;
      const count = stored.has(id) ? 0 : 1;
      stored.add(id);
      return { count };
    });
    const feedback = makeFeedback({ kind: "feature_request", relatedChangelogItemIds: [],
      summary: "Usage optimization audit: Compact large tool outputs." });
    const input = { feedback, memberId: "synthetic-member",
      env: { HOSTED_APP_SESSION_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url") } };
    const first = await recordHostedProductFeedback(input);
    const again = await recordHostedProductFeedback({ ...input,
      feedback: { ...feedback, summary: "Usage optimization audit: Reworded report." } });
    expect(again).toEqual({ feedbackId: first.feedbackId, recorded: false });
    const other = await recordHostedProductFeedback({ ...input, memberId: "other-synthetic-member" });
    expect(other.feedbackId).not.toBe(first.feedbackId);
    const unkeyedId = `product_feedback_${createHash("sha256").update(feedback.idempotencyKey).digest("hex").slice(0, 32)}`;
    expect(first.feedbackId).not.toBe(unkeyedId);
    const changedKey = await recordHostedProductFeedback({ ...input,
      env: { HOSTED_APP_SESSION_HMAC_KEY: Buffer.alloc(32, 8).toString("base64url") } });
    expect(changedKey.feedbackId).not.toBe(first.feedbackId);
    prismaMocks.createMany.mockClear();
    await expect(recordHostedProductFeedback({ ...input, env: {} })).rejects.toThrow("HOSTED_APP_SESSION_HMAC_KEY");
    expect(prismaMocks.createMany).not.toHaveBeenCalled();
    prismaMocks.findThreadContainer.mockResolvedValue({ memberId: "synthetic-group" });
    await expect(recordHostedProductFeedback(input)).rejects.toMatchObject({ code: "HOSTED_USAGE_FEEDBACK_PRIVATE_MEMBER_REQUIRED" });
    expect(prismaMocks.createMany).not.toHaveBeenCalled();
  });

  it("stores anonymous feedback by default and is idempotent by runtime key", async () => {
    const insertedIds = new Set<string>();
    prismaMocks.createMany.mockImplementation(async (args: {
      data: Array<{ id: string }>;
    }) => {
      const id = args.data[0]?.id;
      if (!id || insertedIds.has(id)) {
        return { count: 0 };
      }
      insertedIds.add(id);
      return { count: 1 };
    });

    const feedback = makeFeedback({
      idempotencyKey: "a".repeat(64),
    });
    const first = await recordHostedProductFeedback({
      feedback,
    });
    const second = await recordHostedProductFeedback({
      feedback,
    });

    expect(first.feedbackId).toBe(second.feedbackId);
    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(false);
    expect(prismaMocks.findThreadContainer).not.toHaveBeenCalled();
    expect(prismaMocks.createMany).toHaveBeenCalledTimes(2);
    expect(prismaMocks.createMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      data: [
        expect.objectContaining({
          memberId: null,
          relatedChangelogItemIdsJson: ["native-message-formatting"],
          summary: "Interested in native message formatting.",
        }),
      ],
      skipDuplicates: true,
    }));
  });

  it("links a private member without encoding the member id into the feedback id", async () => {
    const insertedIds = new Set<string>();
    prismaMocks.createMany.mockImplementation(async (args: {
      data: Array<{ id: string }>;
    }) => {
      const id = args.data[0]?.id;
      if (!id || insertedIds.has(id)) {
        return { count: 0 };
      }
      insertedIds.add(id);
      return { count: 1 };
    });
    const feedback = makeFeedback({
      idempotencyKey: "b".repeat(64),
    });

    const first = await recordHostedProductFeedback({
      feedback,
    });
    const second = await recordHostedProductFeedback({
      feedback,
      memberId: "member_explicitly_linked",
    });

    expect(first.feedbackId).toBe(second.feedbackId);
    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(false);
    expect(prismaMocks.findThreadContainer).not.toHaveBeenCalled();
    expect(prismaMocks.createMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: [expect.objectContaining({ memberId: null })],
      }),
    );
    expect(prismaMocks.createMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: [
          expect.objectContaining({
            memberId: "member_explicitly_linked",
          }),
        ],
      }),
    );
  });

  it("links group-runtime feedback to the container member", async () => {
    prismaMocks.findThreadContainer.mockResolvedValue({
      memberId: "member_group_runtime",
    });
    prismaMocks.createMany.mockResolvedValue({ count: 1 });

    await expect(recordHostedProductFeedback({
      feedback: makeFeedback({
        idempotencyKey: "e".repeat(64),
      }),
      memberId: "member_group_runtime",
    })).resolves.toMatchObject({
      recorded: true,
    });

    expect(prismaMocks.findThreadContainer).not.toHaveBeenCalled();
    expect(prismaMocks.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ memberId: "member_group_runtime" })],
      skipDuplicates: true,
    }));
  });

  it("accepts product feedback without changelog ids", async () => {
    prismaMocks.createMany.mockResolvedValue({ count: 1 });

    const interest = await recordHostedProductFeedback({
      feedback: makeFeedback({
        relatedChangelogItemIds: [],
        summary: "Interested in generated song reminders.",
      }),
    });
    const request = await recordHostedProductFeedback({
      feedback: makeFeedback({
        idempotencyKey: "d".repeat(64),
        kind: "feature_request",
        relatedChangelogItemIds: [],
        summary: "Wants Strava integration support.",
      }),
    });

    expect(interest.recorded).toBe(true);
    expect(request.recorded).toBe(true);
    expect(prismaMocks.createMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      data: [
        expect.objectContaining({
          kind: "feature_interest",
          relatedChangelogItemIdsJson: [],
          summary: "Interested in generated song reminders.",
        }),
      ],
    }));
    expect(prismaMocks.createMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: [
        expect.objectContaining({
          kind: "feature_request",
          relatedChangelogItemIdsJson: [],
          summary: "Wants Strava integration support.",
        }),
      ],
    }));
  });

  it.each([
    ["unknown changelog ids", makeFeedback({ relatedChangelogItemIds: ["not-a-real-item"] })],
    ["empty summary", makeFeedback({ summary: " \n\t " })],
    ["oversized summary", makeFeedback({ summary: "x".repeat(HOSTED_PRODUCT_FEEDBACK_SUMMARY_MAX_LENGTH + 1) })],
  ])("rejects %s before persistence", async (_label, feedback) => {
    await expect(recordHostedProductFeedback({
      feedback,
    })).rejects.toMatchObject({
      code: "HOSTED_PRODUCT_FEEDBACK_REJECTED",
      httpStatus: 400,
    });
    expect(prismaMocks.createMany).not.toHaveBeenCalled();
  });
});

describe("normalizeHostedProductFeedback", () => {
  it("accepts canonical changelog feature interest", async () => {
    expect(await normalizeHostedProductFeedback(makeFeedback())).toEqual(makeFeedback());
  });

  it("accepts a newly published changelog id while rejecting unknown ids", async () => {
    const feedback = makeFeedback({
      relatedChangelogItemIds: ["ask-grok-x-research"],
      summary: "Interested in asking Grok about X.",
    });

    expect(await normalizeHostedProductFeedback(feedback)).toEqual(feedback);
    await expect(
      normalizeHostedProductFeedback(makeFeedback({
        relatedChangelogItemIds: ["not-a-real-item"],
      })),
    ).rejects.toThrow(HostedOnboardingError);
  });

  it("normalizes bounded summary text", async () => {
    expect((await normalizeHostedProductFeedback(makeFeedback({
      summary: "  Wants   better message formatting.  ",
    }))).summary).toBe("Wants better message formatting.");
  });

  it("redacts high-confidence contact details and secret-shaped tokens", async () => {
    expect((await normalizeHostedProductFeedback(makeFeedback({
      kind: "feature_request",
      relatedChangelogItemIds: [],
      summary:
        "Email user@example.com, call 415-555-1212, token sk_test_abcdefghijklmnopqrstuvwxyz.",
    }))).summary).toBe(
      "Email [redacted], call [redacted], token [redacted].",
    );
  });

  it("redacts account identifiers, handles, network addresses, and exact health values", async () => {
    expect((await normalizeHostedProductFeedback(makeFeedback({
      kind: "frustration",
      relatedChangelogItemIds: [],
      summary: [
        "Handle @private_person",
        "member_abcdef123",
        "550e8400-e29b-41d4-a716-446655440000",
        "192.0.2.25",
        "0x1234567890abcdef1234567890abcdef12345678",
        "72 bpm",
        "120 mg/dL",
      ].join(", "),
    }))).summary).toBe(
      "Handle [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted]",
    );
  });

  it("redacts compound blood-pressure readings without leaving either component", async () => {
    for (const reading of ["120/80 mmHg", "120 / 80 mmHg"]) {
      const summary = (await normalizeHostedProductFeedback(makeFeedback({
        kind: "frustration",
        relatedChangelogItemIds: [],
        summary: `Blood pressure was ${reading} and the cuff sync failed.`,
      }))).summary;
      expect(summary).toBe(
        "Blood pressure was [redacted] and the cuff sync failed.",
      );
      expect(summary).not.toContain("120");
      expect(summary).not.toContain("80");
    }
  });

  it("throws the hosted onboarding error type for rejected content", async () => {
    await expect(
      normalizeHostedProductFeedback(
        makeFeedback({ relatedChangelogItemIds: ["not-a-real-item"] }),
      ),
    ).rejects.toThrow(HostedOnboardingError);
  });
});

function makeFeedback(input: {
  idempotencyKey?: string;
  kind?: HostedProductFeedbackKind;
  relatedChangelogItemIds?: string[];
  summary?: string;
} = {}) {
  return {
    idempotencyKey: input.idempotencyKey ?? "c".repeat(64),
    kind: input.kind ?? "feature_interest",
    relatedChangelogItemIds:
      input.relatedChangelogItemIds ?? ["native-message-formatting"],
    summary: input.summary ?? "Interested in native message formatting.",
  };
}

import { DatabaseSync } from "node:sqlite";
import { Prisma } from "@prisma/client";
import { sha256Hex } from "@/src/lib/primitives";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  enqueueHostedGroupJoinOutreachTx,
  readHostedGroupJoinOutreachReplyContextTx,
  readHostedGroupJoinOutreachReplyDeliveryContextTx,
  revokeHostedGroupJoinOutreachForRemovedReactionTx,
} from "@/src/lib/hosted-groups/group-join-outreach-store";
import {
  createHostedLinqChatLookupKey,
  createHostedPhoneLookupKey,
} from "@/src/lib/hosted-onboarding/contact-privacy";

const TEST_CONTACT_PRIVACY_KEY =
  "0000000000000000000000000000000000000000000000000000000000000000";

let restoreEnvironment: (() => void) | null = null;

describe("hosted group join outreach store", () => {
  beforeEach(() => {
    restoreEnvironment = configureContactPrivacyKeyring();
  });

  afterEach(() => {
    restoreEnvironment?.();
    restoreEnvironment = null;
  });

  it("collapses duplicate reactions onto the offer-participant durable row", async () => {
    type OutreachRow = {
      id: string;
      nextAttemptAt: Date;
      offerId: string;
      participantPhoneEncrypted: string;
      participantPhoneLookupKey: string;
      requestedAt: Date;
    };
    let row: OutreachRow | null = null;
    const createMany = vi.fn(async (input: {
      data: OutreachRow[];
      skipDuplicates: boolean;
    }) => {
      if (row) {
        return { count: 0 };
      }
      row = input.data[0] ?? null;
      return { count: row ? 1 : 0 };
    });
    const tx = {
      $executeRaw: vi.fn(async () => 0),
      hostedGroupJoinOutreach: {
        createMany,
        findFirst: vi.fn(async () => row ? { id: row.id } : null),
      },
    };
    const requestedAt = new Date("2026-07-24T16:00:00.000Z");

    const first = await enqueueHostedGroupJoinOutreachTx({
      offerId: "hgrpjo_opaque",
      participantPhoneNumber: "+15551234567",
      requestedAt,
      tx: tx as never,
    });
    const second = await enqueueHostedGroupJoinOutreachTx({
      offerId: "hgrpjo_opaque",
      participantPhoneNumber: "+15551234567",
      requestedAt: new Date("2026-07-24T16:01:00.000Z"),
      tx: tx as never,
    });

    expect(first).toEqual({
      kind: "enqueued",
      outreachId: expect.stringMatching(/^hgrpjoa_/u),
    });
    expect(second).toEqual({
      kind: "already_recorded",
      outreachId: first.outreachId,
    });
    expect(createMany).toHaveBeenCalledTimes(1);
    const created = createMany.mock.calls[0]?.[0] as {
      data: OutreachRow[];
    } | undefined;
    expect(created?.data[0]?.participantPhoneEncrypted)
      .not.toContain("+15551234567");
  });

  function createRevokeTx(existing?: {
    deliveries: { skippedAt: Date | null }[];
    id: string;
  } | null) {
    const outreachCreateMany = vi.fn(
      async (_input: {
        data: { participantPhoneEncrypted: string }[];
        skipDuplicates: boolean;
      }) => ({ count: 1 }),
    );
    const deliveryCreate = vi.fn(async () => ({ id: "hld_reaction_removed" }));
    return {
      deliveryCreate,
      outreachCreateMany,
      tx: {
        $executeRaw: vi.fn(async () => 0),
        hostedGroupJoinOutreach: {
          createMany: outreachCreateMany,
          findFirst: vi.fn(async () => existing ?? null),
        },
        hostedLinqDelivery: {
          create: deliveryCreate,
          findUnique: vi.fn(async () => null),
        },
      } as never,
    };
  }

  const revokeInput = {
    allowMissingRowTombstone: true,
    now: new Date("2026-07-24T16:05:00.000Z"),
    offerId: "hgrpjo_opaque",
    participantPhoneNumber: "+15551234567",
  };

  it("records reaction removal as a skipped delivery for a pending outreach", async () => {
    const { deliveryCreate, tx } = createRevokeTx({
      deliveries: [],
      id: "hgrpjoa_opaque",
    });

    await expect(revokeHostedGroupJoinOutreachForRemovedReactionTx({
      ...revokeInput,
      tx,
    })).resolves.toEqual({ kind: "revoked" });

    expect(deliveryCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        groupJoinOutreachId: "hgrpjoa_opaque",
        skipReason: "reaction_removed",
        skippedAt: revokeInput.now,
        source: "hosted_group_join_outreach",
        template: "group_join_outreach",
      }),
      select: { id: true },
    }));
  });

  it("records a tombstone row when a removal arrives before its add", async () => {
    const { deliveryCreate, outreachCreateMany, tx } = createRevokeTx(null);

    await expect(revokeHostedGroupJoinOutreachForRemovedReactionTx({
      ...revokeInput,
      tx,
    })).resolves.toEqual({ kind: "revoked" });

    const created = outreachCreateMany.mock.calls[0]?.[0];
    expect(created?.data[0]?.participantPhoneEncrypted)
      .not.toContain("+15551234567");
    expect(deliveryCreate).toHaveBeenCalled();
  });

  it("does not roll back an outreach whose dispatch already started", async () => {
    const { deliveryCreate, tx } = createRevokeTx({
      deliveries: [{ skippedAt: null }],
      id: "hgrpjoa_opaque",
    });

    await expect(revokeHostedGroupJoinOutreachForRemovedReactionTx({
      ...revokeInput,
      tx,
    })).resolves.toEqual({ kind: "dispatch_started" });

    expect(deliveryCreate).not.toHaveBeenCalled();
  });

  it("leaves an already terminal outreach untouched on duplicate removal", async () => {
    const { deliveryCreate, tx } = createRevokeTx({
      deliveries: [{ skippedAt: new Date("2026-07-24T16:02:00.000Z") }],
      id: "hgrpjoa_opaque",
    });

    await expect(revokeHostedGroupJoinOutreachForRemovedReactionTx({
      ...revokeInput,
      tx,
    })).resolves.toEqual({ kind: "not_pending" });

    expect(deliveryCreate).not.toHaveBeenCalled();
  });

  it("does not tombstone a refused region that had no outreach", async () => {
    const { outreachCreateMany, tx } = createRevokeTx(null);

    await expect(revokeHostedGroupJoinOutreachForRemovedReactionTx({
      ...revokeInput,
      allowMissingRowTombstone: false,
      tx,
    })).resolves.toEqual({ kind: "not_pending" });

    expect(outreachCreateMany).not.toHaveBeenCalled();
  });

  it("chooses the first eligible outreach in one query across exact-chat and line matches", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`
        CREATE TABLE hosted_linq_delivery (id, group_join_outreach_id, source, template, accepted_at,
          delivered_at, status, linq_chat_lookup_key, phone_number_lookup_key, message_lookup_key, attempted_at, source_ref);
        CREATE TABLE hosted_group_join_outreach (id, offer_id, participant_phone_lookup_key);
        CREATE TABLE hosted_group_join_offer (id, group_id, revoked_at);
        CREATE TABLE hosted_group (id, runtime_member_id, join_code);
        CREATE TABLE hosted_member (id, suspended_at);
        CREATE TABLE hosted_group_member (group_id, member_id);
      `);
      const chat = requireChatLookupKey("room-copper");
      const phone = createHostedPhoneLookupKey("+15550000042")!;
      for (const [id, chatKey, attemptedAt] of [
        ["maple", null, 8], ["birch", chat, 2], ["cedar", chat, 2],
      ] as const) {
        database.prepare("INSERT INTO hosted_member VALUES (?, NULL)").run(id);
        database.prepare("INSERT INTO hosted_group VALUES (?, ?, ?)").run(id, id, id);
        database.prepare("INSERT INTO hosted_group_join_offer VALUES (?, ?, NULL)").run(id, id);
        database.prepare("INSERT INTO hosted_group_join_outreach VALUES (?, ?, ?)").run(id, id, phone);
        database.prepare(`INSERT INTO hosted_linq_delivery VALUES (?, ?, 'hosted_group_join_outreach',
          'group_join_outreach', NULL, NULL, 'accepted', ?, ?, NULL, ?, NULL)`).run(id, id, chatKey, phone, attemptedAt);
      }
      const executedSql: string[] = [];
      const query = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const compiled = Prisma.sql(strings, ...values);
        executedSql.push(compiled.sql);
        const args = compiled.values;
        if (!args.every((value): value is string => typeof value === "string")) throw new Error("Expected text parameters");
        return database.prepare(compiled.sql).all(...args);
      });
      const read = (sourceEventId?: string) => readHostedGroupJoinOutreachReplyContextTx({
        linqChatId: "room-copper", participantMemberId: "reader", participantPhoneNumber: "+15550000042",
        recipientPhoneNumber: "+15550000042", sourceEventId, tx: { $queryRaw: query } as never,
      });
      await expect(read()).resolves.toEqual({ joinCode: "cedar", outreachId: "cedar" });
      expect(query).toHaveBeenCalledTimes(1);
      expect(executedSql[0]).toMatch(/LIMIT 1/);
      database.exec("INSERT INTO hosted_group_member VALUES ('cedar', 'reader')");
      await expect(read()).resolves.toMatchObject({ outreachId: "birch" });
      database.prepare(`INSERT INTO hosted_linq_delivery (group_join_outreach_id, template, status, source_ref)
        VALUES ('birch', 'invite_signup', 'attempted', ?)`).run(":e" + sha256Hex("copper-event").slice(0, 32));
      await expect(read()).resolves.toMatchObject({ outreachId: "maple" });
      await expect(read("copper-event")).resolves.toMatchObject({ outreachId: "birch" });
      database.exec(`INSERT INTO hosted_linq_delivery (group_join_outreach_id, template, status, source_ref)
        VALUES ('birch', 'invite_signup', 'accepted', NULL)`);
      await expect(read("copper-event")).resolves.toMatchObject({ outreachId: "maple" });
      database.exec("UPDATE hosted_member SET suspended_at = 1 WHERE id = 'birch'");
      database.exec("UPDATE hosted_group_join_offer SET revoked_at = 1 WHERE id = 'maple'");
      await expect(read("copper-event")).resolves.toBeNull();
    } finally {
      database.close();
    }
  });

  it.each([
    {
      expected: true,
      label: "available delivery context",
      liveSignupDelivery: null,
      outreach: {
        offer: {
          group: {
            id: "hgrp_opaque",
            joinCode: "join_opaque",
            runtimeMember: { suspendedAt: null },
            runtimeMemberId: "hbm_runtime",
          },
          revokedAt: null,
        },
      },
    },
    {
      expected: false,
      label: "live signup delivery",
      liveSignupDelivery: { id: "hld_live_signup" },
      outreach: {
        offer: {
          group: {
            id: "hgrp_opaque",
            joinCode: "join_opaque",
            runtimeMember: { suspendedAt: null },
            runtimeMemberId: "hbm_runtime",
          },
          revokedAt: null,
        },
      },
    },
    {
      expected: false,
      label: "revoked offer",
      liveSignupDelivery: null,
      outreach: {
        offer: {
          group: {
            id: "hgrp_opaque",
            joinCode: "join_opaque",
            runtimeMember: { suspendedAt: null },
            runtimeMemberId: "hbm_runtime",
          },
          revokedAt: new Date("2026-07-24T16:01:00.000Z"),
        },
      },
    },
    {
      expected: false,
      label: "suspended group runtime",
      liveSignupDelivery: null,
      outreach: {
        offer: {
          group: {
            id: "hgrp_opaque",
            joinCode: "join_opaque",
            runtimeMember: {
              suspendedAt: new Date("2026-07-24T16:01:00.000Z"),
            },
            runtimeMemberId: "hbm_runtime",
          },
          revokedAt: null,
        },
      },
    },
  ])("returns reply delivery context only for $label", async ({
    expected,
    liveSignupDelivery,
    outreach,
  }) => {
    const tx = {
      $executeRaw: vi.fn(async () => 0),
      hostedGroupJoinOutreach: {
        findFirst: vi.fn(async () => outreach),
      },
      hostedGroupMember: {
        findUnique: vi.fn(async () => null),
      },
      hostedLinqDelivery: {
        findFirst: vi.fn(async () => liveSignupDelivery),
      },
    };

    await expect(readHostedGroupJoinOutreachReplyDeliveryContextTx({
      outreachId: "hgrpjoa_opaque",
      tx: tx as never,
    })).resolves.toEqual(
      expected
        ? { joinCode: "join_opaque", kind: "available" }
        : null,
    );
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("excludes the persisted signup delivery while reauthorizing its retry", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const tx = {
      $executeRaw: vi.fn(async () => 0),
      hostedGroupJoinOutreach: {
        findFirst: vi.fn(async () => ({
          offer: {
            group: {
              id: "hgrp_opaque",
              joinCode: "join_opaque",
              runtimeMember: { suspendedAt: null },
              runtimeMemberId: "hbm_runtime",
            },
            revokedAt: null,
          },
        })),
      },
      hostedGroupMember: {
        findUnique: vi.fn(async () => null),
      },
      hostedLinqDelivery: { findFirst },
    };

    await expect(readHostedGroupJoinOutreachReplyDeliveryContextTx({
      excludeSignupDeliveryId: "hld_retry",
      outreachId: "hgrpjoa_opaque",
      tx: tx as never,
    })).resolves.toEqual({
      joinCode: "join_opaque",
      kind: "available",
    });

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: { not: "hld_retry" },
      }),
    }));
  });

  it("reports a web join separately from lost outreach authority", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const findMembership = vi.fn().mockResolvedValue({ id: "hgrpm_opaque" });
    const tx = {
      $executeRaw: vi.fn(async () => 0),
      hostedGroupJoinOutreach: {
        findFirst: vi.fn(async () => ({
          offer: {
            group: {
              id: "hgrp_opaque",
              joinCode: "join_opaque",
              runtimeMember: { suspendedAt: null },
              runtimeMemberId: "hbm_runtime",
            },
            revokedAt: null,
          },
        })),
      },
      hostedGroupMember: {
        findUnique: findMembership,
      },
      hostedLinqDelivery: { findFirst },
    };

    await expect(readHostedGroupJoinOutreachReplyDeliveryContextTx({
      memberId: "hbm_participant",
      outreachId: "hgrpjoa_opaque",
      tx: tx as never,
    })).resolves.toEqual({
      joinCode: "join_opaque",
      kind: "already_member",
    });

    expect(findMembership).toHaveBeenCalledWith({
      where: {
        groupId_memberId: {
          groupId: "hgrp_opaque",
          memberId: "hbm_participant",
        },
      },
      select: { id: true },
    });
    expect(findFirst).not.toHaveBeenCalled();
  });
});

function configureContactPrivacyKeyring(): () => void {
  const previousKeys = process.env.HOSTED_CONTACT_PRIVACY_KEYS;
  const previousVersion =
    process.env.HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION;
  process.env.HOSTED_CONTACT_PRIVACY_KEYS =
    `v1:${TEST_CONTACT_PRIVACY_KEY}`;
  process.env.HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION = "v1";
  clearHostedOnboardingEnvCache();

  return () => {
    restoreEnv("HOSTED_CONTACT_PRIVACY_KEYS", previousKeys);
    restoreEnv(
      "HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION",
      previousVersion,
    );
    clearHostedOnboardingEnvCache();
  };
}

function clearHostedOnboardingEnvCache(): void {
  delete (
    globalThis as typeof globalThis & {
      __murphHostedOnboardingEnv?: unknown;
    }
  ).__murphHostedOnboardingEnv;
}

function requireChatLookupKey(chatId: string): string {
  const lookupKey = createHostedLinqChatLookupKey(chatId);
  if (!lookupKey) {
    throw new Error("Expected a valid test chat lookup key.");
  }
  return lookupKey;
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

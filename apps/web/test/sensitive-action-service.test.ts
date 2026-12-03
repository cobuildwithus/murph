import type { PrismaClient } from "@prisma/client";
import { COSEALG } from "@simplewebauthn/server/helpers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authenticator } from "./approval-webauthn-fixture";

const mocks = vi.hoisted(() => ({
  readApprovalPasskeyState: vi.fn(),
  prepareApprovalPasskeyWrite: vi.fn(),
  commitApprovalPasskeyWriteTx: vi.fn(),
  resolveHostedPublicOrigin: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/src/lib/hosted-web/public-url", () => ({
  resolveHostedPublicOrigin: mocks.resolveHostedPublicOrigin,
}));

vi.mock("@/src/lib/sensitive-actions/passkey-store", () => ({
  readApprovalPasskeyState: mocks.readApprovalPasskeyState,
  prepareApprovalPasskeyWrite: mocks.prepareApprovalPasskeyWrite,
  commitApprovalPasskeyWriteTx: mocks.commitApprovalPasskeyWriteTx,
}));

import {
  buildSensitiveActionMessage,
  buildSettingsSensitiveActionBinding,
  createSensitiveActionChallenge,
  verifySensitiveActionChallenge,
  consumeSensitiveActionChallengeTx,
} from "@/src/lib/sensitive-actions/server";

const account = authenticator();
const now = new Date("2026-06-24T12:00:00.000Z");

describe("sensitive action challenges", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.readApprovalPasskeyState.mockResolvedValue({ credentials: [account.credential], memberId: "member_123", encrypted: "synthetic" });
    mocks.prepareApprovalPasskeyWrite.mockResolvedValue({ memberId: "member_123", expectedEncrypted: "synthetic", nextEncrypted: "synthetic-next" });

    mocks.resolveHostedPublicOrigin.mockReturnValue("https://www.withmurph.ai");

  });

  it("builds a deterministic session-bound settings binding and message", () => {
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });

    expect(bindingHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(buildSensitiveActionMessage({
      bindingHash,
      expiresAt: new Date("2026-06-24T12:15:00.000Z"),
      kind: "vault.export",
      origin: "https://www.withmurph.ai",
      token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
    })).toBe([
      "Murph sensitive action authorization",
      "Version: 1",
      "Origin: https://www.withmurph.ai",
      "Action: vault.export",
      `Binding: sha256:${bindingHash}`,
      "Challenge: sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
      "Expires At: 2026-06-24T12:15:00.000Z",
    ].join("\n"));
  });

  it("accepts one matching passkey assertion and rejects replay", async () => {
    const prisma = createPrismaFake();
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const assertion = account.assertion({ customMessage: challenge.message });
    const input = {
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash,
      kind: "vault.export" as const,
      memberId: "member_123",
      now,
      prisma,

    };

    await expect(verifyAndConsumeSensitiveActionChallenge(input)).resolves.toBeUndefined();
    await expect(verifyAndConsumeSensitiveActionChallenge(input)).rejects.toMatchObject({
      code: "SENSITIVE_ACTION_UNAVAILABLE",
    });
  });

  it("rejects cross-action and cross-session bindings without consuming the challenge", async () => {
    const prisma = createPrismaFake();
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const assertion = account.assertion({ customMessage: challenge.message });

    await expect(verifyAndConsumeSensitiveActionChallenge({
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash: "b".repeat(64),
      kind: "assistant.action.approve",
      memberId: "member_123",
      now,
      prisma,

    })).rejects.toMatchObject({ code: "SENSITIVE_ACTION_UNAVAILABLE" });

    expect(prisma.__rows.size).toBe(1);
  });

  it("rejects expired challenges before reading approval credentials", async () => {
    const prisma = createPrismaFake();
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const assertion = account.assertion({ customMessage: challenge.message });

    await expect(verifyAndConsumeSensitiveActionChallenge({
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now: new Date(now.getTime() + 16 * 60 * 1000),
      prisma,

    })).rejects.toMatchObject({ code: "SENSITIVE_ACTION_UNAVAILABLE" });

    expect(mocks.readApprovalPasskeyState).not.toHaveBeenCalled();
    expect(prisma.__rows.size).toBe(1);
  });

  it("leaves unrelated expired challenges for the bounded retention owner", async () => {
    const prisma = createPrismaFake();
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now: new Date(now.getTime() + 16 * 60 * 1000),
      prisma,
    });

    expect(prisma.__rows.size).toBe(2);
  });

  it("allows exactly one concurrent consume", async () => {
    const prisma = createPrismaFake();
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const assertion = account.assertion({ customMessage: challenge.message });
    const input = {
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash,
      kind: "vault.export" as const,
      memberId: "member_123",
      now,
      prisma,

    };

    const results = await Promise.allSettled([
      verifyAndConsumeSensitiveActionChallenge(input),
      verifyAndConsumeSensitiveActionChallenge(input),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(prisma.__rows.size).toBe(0);
  });

  it("does not consume when credential storage is unavailable", async () => {
    const prisma = createPrismaFake();
    mocks.readApprovalPasskeyState.mockRejectedValueOnce(new Error("storage unavailable"));
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const assertion = account.assertion({ customMessage: challenge.message });

    await expect(verifyAndConsumeSensitiveActionChallenge({
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,

    })).rejects.toThrow("storage unavailable");

    expect(prisma.__rows.size).toBe(1);
  });

  it("does not consume a challenge signed by another passkey", async () => {
    const prisma = createPrismaFake();
    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const other = authenticator();
    const assertion = other.assertion({ customMessage: challenge.message });

    await expect(verifyAndConsumeSensitiveActionChallenge({
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,

    })).rejects.toMatchObject({ code: "SENSITIVE_ACTION_INVALID_SIGNATURE" });

    expect(prisma.__rows.size).toBe(1);
  });

  it.each(["approval.passkey.enroll", "approval.recovery-key.rotate"] as const)("rejects RSA proof for %s without changing credentials or consuming the challenge", async (kind) => {
    const prisma = createPrismaFake();
    const memberId = "member_rsa";
    const rsa = authenticator(undefined, undefined, COSEALG.RS256);
    mocks.readApprovalPasskeyState.mockResolvedValue({ credentials: [rsa.credential], memberId, encrypted: "stored" });
    const bindingHash = buildSettingsSensitiveActionBinding({ kind, memberId, sessionId: "rsa_session" });
    const challenge = await createSensitiveActionChallenge({ bindingHash, kind, memberId, now, prisma });
    const authorization = { method: "passkey", token: challenge.token, assertion: rsa.assertion({ customMessage: challenge.message }) };
    await expect(verifyAndConsumeSensitiveActionChallenge({ authorization, bindingHash, kind, memberId, now, prisma }))
      .rejects.toMatchObject({ code: "SENSITIVE_ACTION_SETUP_REQUIRED" });
    expect(mocks.prepareApprovalPasskeyWrite).not.toHaveBeenCalled();
    expect(prisma.__rows.size).toBe(1);
  });

  it("fails closed when no approval passkey is enrolled", async () => {
    const prisma = createPrismaFake();
    mocks.readApprovalPasskeyState.mockResolvedValueOnce({ credentials: [], encrypted: null, memberId: "member_123" });

    const bindingHash = buildSettingsSensitiveActionBinding({
      kind: "vault.export",
      memberId: "member_123",
      sessionId: "session_123",
    });
    const challenge = await createSensitiveActionChallenge({
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,
    });
    const assertion = account.assertion({ customMessage: challenge.message });

    await expect(verifyAndConsumeSensitiveActionChallenge({
      authorization: { method: "passkey", assertion, token: challenge.token },
      bindingHash,
      kind: "vault.export",
      memberId: "member_123",
      now,
      prisma,

    })).rejects.toMatchObject({ code: "SENSITIVE_ACTION_SETUP_REQUIRED" });
    expect(prisma.__rows.size).toBe(1);
  });
});

function createPrismaFake() {
  type Row = {
    bindingHash: string;
    createdAt: Date;
    expiresAt: Date;
    kind: string;
    memberId: string;
    tokenHash: string;
  };
  const rows = new Map<string, Row>();
  const prisma = {
    __rows: rows,
    $queryRaw: vi.fn().mockResolvedValue([]),
    hostedMember: { findUnique: vi.fn().mockResolvedValue({ suspendedAt: null }) },
    hostedMemberApprovalCredentials: { findUnique: vi.fn().mockResolvedValue(null) },
    async $transaction<T>(callback: (tx: PrismaClient) => Promise<T>) {
      return callback(prisma as unknown as PrismaClient);
    },
    hostedSensitiveActionChallenge: {
      async create({ data }: { data: Row }) {
        rows.set(data.tokenHash, data);
        return data;
      },
      async deleteMany({ where }: {
        where: {
          bindingHash?: string;
          expiresAt?: { gt?: Date; lte?: Date };
          kind?: string;
          memberId?: string;
          tokenHash?: string;
        };
      }) {
        let count = 0;
        for (const [tokenHash, row] of rows) {
          const matchesExpiryCleanup = where.expiresAt?.lte instanceof Date
            && row.expiresAt <= where.expiresAt.lte;
          const matchesExact = where.tokenHash === tokenHash
            && (!where.memberId || where.memberId === row.memberId)
            && (!where.kind || where.kind === row.kind)
            && (!where.bindingHash || where.bindingHash === row.bindingHash)
            && (!(where.expiresAt?.gt instanceof Date) || row.expiresAt > where.expiresAt.gt);
          if (matchesExpiryCleanup || matchesExact) {
            rows.delete(tokenHash);
            count += 1;
          }
        }
        return { count };
      },
      async findUnique({ where }: { where: { tokenHash: string } }) {
        return rows.get(where.tokenHash) ?? null;
      },
    },
  };
  return prisma as unknown as PrismaClient & { __rows: Map<string, Row> };
}

async function verifyAndConsumeSensitiveActionChallenge(input: Parameters<typeof verifySensitiveActionChallenge>[0]) {
  const challenge = await verifySensitiveActionChallenge(input);
  return input.prisma.$transaction((prisma) => consumeSensitiveActionChallengeTx({ challenge, now: input.now, prisma }));
}

import "server-only";
import type { Prisma } from "@prisma/client";
import * as z from "@murphai/contracts/zod-runtime";
import { hostedOnboardingError } from "../hosted-onboarding/errors";
import type { HostedAuthTransport } from "./admission";
import { lockHostedAuthOtpTx } from "./otp-store";
import { openAuthRecord, sealAuthRecord } from "./record-crypto";

export type HostedAuthSmsSource = HostedAuthTransport | "credential";
export const SMS_BUDGET_ID = "sms-send-budget:v1";
const dayMs = 86_400_000;
const dailyCents = 1_000;
const reservations = z.array(z.object({
  at: z.number().int().min(0),
  source: z.enum(["browser", "native", "credential"]),
  cents: z.union([z.literal(50), z.literal(200)]),
}).strict()).min(1).max(20);

type SmsSend = { source: HostedAuthSmsSource; phoneNumber: string };

// Admission estimates include headroom for segmentation and approval fees.
// The +1 tier covers the whole North American Numbering Plan, including islands.
// Only the amount, time and server-selected source enter the encrypted record.
export function reserveSmsSend(value: unknown, now: number, { source, phoneNumber }: SmsSend): string {
  const previous = value === null ? [] : reservations.parse(JSON.parse(z.string().parse(value)));
  const active = previous.filter((entry) => entry.at > now - dayMs);
  const cents = /^\+1[2-9]\d{2}[2-9]\d{6}$/u.test(phoneNumber) ? 50 : 200;
  const exceeds = (entries: typeof active, minuteLimit: number, allowance: number) =>
    entries.filter((entry) => entry.at > now - 60_000).length >= minuteLimit
    || entries.reduce((total, entry) => total + entry.cents, cents) > allowance;

  if (exceeds(active, 12, dailyCents)
    || (source !== "credential" && exceeds(active.filter((entry) => entry.source === source), 6, dailyCents / 2))) {
    throw hostedOnboardingError({
      code: "AUTH_RATE_LIMITED", httpStatus: 429, retryable: true,
      message: "SMS verification is temporarily unavailable. Try again later.",
    });
  }
  return JSON.stringify([...active, { at: now, source, cents }]);
}

// One short transaction reserves all limits and replaces the challenge. Read
// database time after acquiring the shared lock, even when a sender had to wait.
export async function reserveHostedAuthSmsTx(tx: Prisma.TransactionClient, input: SmsSend): Promise<Date> {
  await lockHostedAuthOtpTx(tx, SMS_BUDGET_ID);
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
  const where: Prisma.HostedAuthRecordWhereUniqueInput = { model_id: { model: "verification", id: SMS_BUDGET_ID } };
  const row = await tx.hostedAuthRecord.findUnique({ where });
  const current = row ? await openAuthRecord(row, tx) : null;
  const data = await sealAuthRecord("verification", {
    id: SMS_BUDGET_ID, identifier: SMS_BUDGET_ID,
    value: reserveSmsSend(current ? current.value : null, now.getTime(), input),
    createdAt: current?.createdAt ?? now, updatedAt: now, expiresAt: new Date(now.getTime() + dayMs),
  }, tx);
  await tx.hostedAuthRecord.upsert({ where, create: data, update: data });
  return now;
}

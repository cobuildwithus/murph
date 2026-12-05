import "server-only";
import type { Prisma } from "@prisma/client";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { sealHealthTexts } from "../health-wins/crypto";
import { assertHealthTimeEnabled } from "../health-wins/flag";
import { mondayOf } from "../health-you/commitments/catalog";
import { dbDate } from "../health-you/commitments/sealed";
import { healthTimeLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { lockHostedMemberRow } from "../hosted-onboarding/shared";
import { earningDay, type TimeZones } from "./day";
import { receiptBinding, receiptSchema, type TimeReceipt } from "./receipt";

/** Prepare before opening the transaction. The returned operation carries only the sealed receipt and identity. */
export async function prepareTimeEntry(memberId: string, instant: Date, zones: TimeZones, input: Omit<TimeReceipt, "weekStart">) {
  const date = earningDay(instant, zones);
  const receipt = receiptSchema.parse({ ...input, weekStart: mondayOf(date) });
  const { current } = healthTimeLookupKeys(memberId, receipt.class, date);
  const [encrypted] = await sealHealthTexts([{ ...receiptBinding(memberId, current, date), value: JSON.stringify(receipt) }]);
  return insertTimeEntry.bind(null, memberId, receipt.class, date, current, encrypted);
}

async function insertTimeEntry(memberId: string, stableClass: string, date: string, lookup: string,
  receiptEncrypted: string, tx: Prisma.TransactionClient & { $connect?: never }) {
  // game/service.ts commandTransaction documents owner before game. Callers touching both must acquire in that order.
  await lockHostedMemberRow(tx, memberId, { noKeyUpdate: true });
  assertHealthTimeEnabled(memberId);
  await assertBrowserVaultMemberAuthority({ memberId, prisma: tx });
  const { current, candidates } = healthTimeLookupKeys(memberId, stableClass, date);
  const existing = await tx.healthTimeEntry.findFirst({ where: { memberId, lookup: { in: candidates } } });
  if (existing) return { inserted: false, receipt: existing };
  if (current !== lookup) throw new Error("Prepare the time entry again after key rotation.");
  const result = await tx.healthTimeEntry.createMany({
    data: { memberId, lookup, day: dbDate(date), receiptEncrypted }, skipDuplicates: true,
  });
  const receipt = await tx.healthTimeEntry.findUniqueOrThrow({ where: { memberId_lookup: { memberId, lookup } } });
  return { inserted: result.count === 1, receipt };
}

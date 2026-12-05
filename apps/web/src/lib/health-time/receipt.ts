import "server-only";
import * as z from "@murphai/contracts/zod-runtime";
import type { HealthTimeEntry } from "@prisma/client";
import { openHealthTexts } from "../health-wins/crypto";
import { day } from "../health-you/commitments/sealed";

const seconds = z.tuple([z.literal(0), z.number().int().nonnegative(), z.number().int().nonnegative()])
  .refine(([, estimate, high]) => estimate <= high);
export const receiptSchema = z.strictObject({
  class: z.string().min(1), dose: z.number().nonnegative(), unit: z.string().min(1),
  reference: seconds, personal: seconds.nullable(),
  sourceKind: z.string().min(1), sourceId: z.string().min(1), weekStart: z.iso.date(),
  modelVersion: z.string().min(1), catalogVersion: z.string().min(1),
});
export type TimeReceipt = z.infer<typeof receiptSchema>;

export function receiptBinding(memberId: string, lookup: string, date: string) {
  return { memberId, table: "health_time_entry", rowId: lookup, field: `receipt:${date}` } as const;
}

export async function openTimeReceipts(memberId: string, rows: readonly HealthTimeEntry[], signal?: AbortSignal) {
  const values = await openHealthTexts(rows.map(row => ({
    ...receiptBinding(memberId, row.lookup, day(row.day)), value: row.receiptEncrypted,
  })), signal);
  return values.map((text, i) => ({
    day: day(rows[i].day), createdAt: rows[i].createdAt, ...receiptSchema.parse(JSON.parse(text)),
  }));
}

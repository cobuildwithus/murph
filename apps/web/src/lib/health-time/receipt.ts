import "server-only";
import * as z from "@murphai/contracts/zod-runtime";
import type { HealthTimeEntry, HealthTimeKind } from "@prisma/client";
import { openHealthTexts } from "../health-wins/crypto";
import { day } from "../health-you/commitments/sealed";
import { mondayOf } from "../health-you/commitments/catalog";

const seconds = z.tuple([z.literal(0), z.number().int().nonnegative(), z.number().int().nonnegative()])
  .refine(([, estimate, high]) => estimate <= high);
const kernelState = {
  version: z.number().int().positive(), state: z.record(z.string(), z.json()),
};
const valuations = {
  settlement: z.strictObject(kernelState),
  standard: seconds, reference: seconds.nullish(), personal: seconds.nullish(),
  modelVersion: z.string().min(1), catalogVersion: z.string().min(1),
};
export const weekStartSchema = z.iso.date().refine(value => value === mondayOf(value));
export const receiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("occurrence"), weekStart: weekStartSchema, ...valuations,
    class: z.string().min(1), dose: z.number().nonnegative(), unit: z.string().min(1),
    sourceKind: z.string().min(1), sourceId: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal("workout_alias"), weekStart: weekStartSchema, copyId: z.string().min(1),
    occurrenceId: z.string().min(1), ownerDay: z.iso.date().optional(), spanGroup: z.string().optional(),
    revised: z.literal(true).optional(), interval: z.tuple([z.number(),z.number()]) }),
  z.strictObject({
    kind: z.literal("week_pin"), weekStart: weekStartSchema, ...kernelState,
  }),
  z.strictObject({ kind: z.literal("week_seal"), weekStart: weekStartSchema, ...valuations }),
]);
export type TimeReceipt = z.infer<typeof receiptSchema>;

export function receiptBinding(memberId: string, lookup: string, date: string, kind: HealthTimeKind) {
  return { memberId, table: "health_time_entry", rowId: lookup, field: `receipt:${kind}:${date}` } as const;
}

export async function openTimeReceipts(memberId: string, rows: readonly HealthTimeEntry[], signal?: AbortSignal) {
  const values = await openHealthTexts(rows.map(row => ({
    ...receiptBinding(memberId, row.lookup, day(row.day), row.kind), value: row.receiptEncrypted,
  })), signal);
  return values.map((text, i) => {
    const row = rows[i], receipt = receiptSchema.parse(JSON.parse(text));
    if (receipt.kind !== row.kind || receipt.weekStart !== mondayOf(day(row.day))) throw new Error("Invalid time receipt binding.");
    return { ...receipt, day: day(row.day), sequence: row.sequence, createdAt: row.createdAt };
  });
}

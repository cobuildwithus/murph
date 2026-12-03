import * as z from "@murphai/contracts/zod-runtime";
import { openHealthTexts } from "../../health-wins/crypto";
import { isIdea, type Spec } from "./catalog";

const specSchema = z.object({
  idea: z.string().refine(isIdea),
  goal: z.number().int().positive(),
  threshold: z.number().int().nullable(),
  weeks: z.number().int().positive().nullable(),
});

export const day = (value: Date) => value.toISOString().slice(0, 10);
export const dbDate = (value: string) => new Date(value + "T00:00:00Z");

/** A goal's idea and numbers are sealed to its member and row. */
export function binding(memberId: string, id: string) {
  return { memberId, table: "health_commitment", rowId: id, field: "spec" } as const;
}

export async function openSpecs(memberId: string, rows: { id: string; specEncrypted: string }[], signal?: AbortSignal) {
  const texts = await openHealthTexts(rows.map((r) => ({ ...binding(memberId, r.id), value: r.specEncrypted })), signal);
  return texts.map((text) => specSchema.parse(JSON.parse(text)) as Spec);
}

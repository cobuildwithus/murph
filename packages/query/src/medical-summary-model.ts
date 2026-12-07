import { normalizeIanaTimeZone } from "@murphai/contracts/time";
import * as z from "@murphai/contracts/zod-runtime";

export const sectionLimits = {
  Allergies: 16, Conditions: 24, Medications: 20, Vaccines: 12,
  "Surgeries and procedures": 12, "Recent lab results": 24, "Latest vitals": 12,
  "Family history": 12, "Doctors and hospitals": 12, "Recent visits": 10,
} as const;
export type Heading = keyof typeof sectionLimits;
const group = z.enum(["current", "past", "unknown"]);
export type ConditionGroup = z.infer<typeof group>;
export const cell = (text: string, max = 320) =>
  (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text).replaceAll("μ", "µ");
const text = z.string().max(320);
const count = z.number().int().nonnegative();
const row = z.object({ label: text, detail: z.string().max(800) });
const lab = z.object({
  test: text, value: text, unit: text, range: text, flag: z.enum(["", "LOW", "HIGH", "ABNORMAL", "CRITICAL"]),
  date: text, pending: z.literal(true).optional(),
});
const labs = z.object({
  heading: z.literal("Recent lab results"), rows: lab.array().max(24), omitted: count,
  inRangeOmitted: count, inRangeOmittedDate: text.optional(),
});
export type LabSection = z.infer<typeof labs>;
const section = z.discriminatedUnion("heading", [
  labs,
  z.object({ heading: z.literal("Conditions"), rows: row.extend({ group }).array().max(24), omitted: count }),
  z.object({ heading: z.enum(["Allergies", "Medications", "Vaccines", "Surgeries and procedures", "Latest vitals",
    "Family history", "Doctors and hospitals", "Recent visits"]), rows: row.array().max(24), omitted: count }),
]);
export const medicalSummarySchema = z.object({
  timeZone: z.string().refine(tz => normalizeIanaTimeZone(tz) !== null).optional(),
  name: text.nullable(), dob: z.iso.date().nullable(), sections: section.array().max(10), sources: text.array().max(24),
});
export type MedicalSummary = z.infer<typeof medicalSummarySchema>;

const months = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];
export function summaryDate(raw: string, full = false): string {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T.*)?)?)?$/u.exec(raw);
  if (!match?.[2]) return raw;
  const month = months[Number(match[2]) - 1];
  if (!month) return raw;
  const name = full ? month : month.slice(0, 3);
  return match[3] ? `${name} ${Number(match[3])}, ${match[1]}` : `${name} ${match[1]}`;
}

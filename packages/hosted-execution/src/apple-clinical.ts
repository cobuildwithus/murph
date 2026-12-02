import * as z from "@murphai/contracts/zod-runtime";

const pointer = { batchId: z.string().uuidv4(), enrollmentId: z.string().uuidv4() };
const address = { ...pointer, eventId: z.string().uuidv4() };
export const appleClinicalReadSchema = z.strictObject({ ...address, includeBody: z.boolean() });
const count = z.number().int().nonnegative();
export const appleClinicalOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("complete"), r4: count, dstu2: count, unknownRelease: count,
    unorderableRevision: count, reviewed: count, created: count, superseded: count, retracted: count }),
  z.strictObject({ status: z.literal("failed"), code: z.literal("CLINICAL_IMPORT_CONFLICT") }),
]);
export const appleClinicalAckSchema = z.strictObject({ ...address, outcome: appleClinicalOutcomeSchema });
export const appleClinicalReadResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("gone") }),
  z.strictObject({ state: z.literal("current") }),
  z.strictObject({ state: z.literal("staged"), acceptedAt: z.iso.datetime(), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    body: z.string().min(1).max(1_398_104) }),
]);
export type AppleClinicalRead = z.infer<typeof appleClinicalReadSchema>;
export type AppleClinicalAck = z.infer<typeof appleClinicalAckSchema>;
export type AppleClinicalReadResponse = z.infer<typeof appleClinicalReadResponseSchema>;

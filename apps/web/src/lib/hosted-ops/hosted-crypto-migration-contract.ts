import * as z from "@murphai/contracts/zod-runtime";

const count = z.number().int().nonnegative();
const metadataId = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_.:/+-]+$/u);
const cursor = z.string().min(1).max(128).refine(id => id.trim().length > 0 && !id.includes("\0"));
const operation = z.enum(["resign-authority-batch", "rotate-active-recipient-batch", "rewrap-kms-readable-batch", "rewrap-decrypt-only-runtime-batch"]);

export const migrationRequest = z.strictObject({
  operation,
  afterId: cursor.optional(),
  limit: z.number().int().min(1).max(50).default(25),
});
export type MigrationRequest = z.input<typeof migrationRequest>;

const page = { conflicts: count, nextAfterId: metadataId.max(128).nullable() };
export const migrationPage = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("resign-authority-batch"), resigned: count, ...page }),
  z.strictObject({ operation: z.literal("rotate-active-recipient-batch"), rotated: count, ...page }),
  z.strictObject({ operation: z.literal(["rewrap-kms-readable-batch", "rewrap-decrypt-only-runtime-batch"]), scanned: count, rewrapped: count, skipped: count, ...page }),
]);

const recipientKey = z.strictObject({ keyId: metadataId, alg: z.enum(["ML-KEM-768", "P-256"]) });
const group = {
  domain: z.enum(["control", "device", "ingress", "runtime"]),
  status: z.enum(["active", "decrypt_only", "retired", "disabled"]),
  count,
};
const activeConfig = z.strictObject({
  authority: z.strictObject({ keyVersionName: metadataId, alg: z.enum(["GCP-KMS-ML-DSA-65", "GCP-KMS-EC-P256-SHA256"]) }),
  recipients: z.strictObject({ cloudflareAutomation: recipientKey, teeRuntime: recipientKey.nullable(), recovery: recipientKey.nullable() }),
});
const blockers = z.strictObject({
  activeConfigReady: z.boolean(),
  readableNonMlDsaAuthorityCount: count,
  readableNonMlKemRecipientWrapCount: count,
  readableMissingRequiredWrapCount: count,
  readableMalformedEnvelopeCount: count,
});

export function isActiveConfigReady(config: z.infer<typeof activeConfig>) {
  return config.authority.alg === "GCP-KMS-ML-DSA-65"
    && Object.values(config.recipients).every(key => key === null || key.alg === "ML-KEM-768");
}

export function readyForHardCut(counts: z.infer<typeof blockers>) {
  return counts.activeConfigReady && counts.readableNonMlDsaAuthorityCount === 0
    && counts.readableNonMlKemRecipientWrapCount === 0 && counts.readableMissingRequiredWrapCount === 0
    && counts.readableMalformedEnvelopeCount === 0;
}

export const migrationRecipients = ["web-control-kms", "web-device-kms", "web-ingress-kms", "cloudflare-automation-secret", "tee-runtime-attested", "recovery-offline"] as const;

export const migrationStatus = z.strictObject({
  env: metadataId,
  ...activeConfig.shape,
  authorityCounts: z.array(z.strictObject({ ...group, alg: metadataId.nullable() })),
  recipientWrapCounts: z.array(z.strictObject({
    ...group, recipient: z.enum([...migrationRecipients, "unknown"]),
    kind: metadataId.nullable(), recipientKeyId: metadataId.nullable(),
  })),
  readiness: blockers.extend({
    activeStaleAutomationWrapCount: count, decryptOnlyRuntimeLegacyWrapCount: count, readyForHardCut: z.boolean(),
  }).refine(readiness => readiness.readyForHardCut === readyForHardCut(readiness)),
}).refine(status => status.readiness.activeConfigReady === isActiveConfigReady(status));
export type MigrationStatus = z.infer<typeof migrationStatus>;

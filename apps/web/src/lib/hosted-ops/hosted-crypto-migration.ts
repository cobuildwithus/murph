import "server-only";

import { detectHostedAuthorityVerifyPublicKeyAlgorithm, type HostedRecipientPublicJwk } from "@murphai/runtime-state";
import { Prisma, type PrismaClient } from "@prisma/client";

import {
  resignHostedDomainRootEnvelopesBatch,
  rewrapDecryptOnlyRuntimeHostedDomainRootsBatch,
  rewrapKmsReadableHostedDomainRootsToActiveRecipientsBatch,
  rotateHostedDomainRootsToActiveRecipientBatch,
} from "../hosted-crypto/domain-root-store";
import { readHostedWebCryptoPublicConfig } from "../hosted-crypto/env";
import { getPrisma } from "../prisma";
import { migrationRecipients, migrationRequest, migrationStatus, readyForHardCut, type MigrationRequest, type MigrationStatus } from "./hosted-crypto-migration-contract";

function readHostedWebCryptoConfigMetadata(): Pick<MigrationStatus, "env" | "authority" | "recipients"> {
  const active = readHostedWebCryptoPublicConfig();
  return {
    env: active.env,
    authority: {
      keyVersionName: active.authoritySignKeyVersionName,
      alg: `GCP-KMS-${detectHostedAuthorityVerifyPublicKeyAlgorithm(active.authoritySignPublicKeyPem)}`,
    },
    recipients: {
      cloudflareAutomation: recipientMetadata(active.cloudflareAutomationRecipientKeyId, active.cloudflareAutomationPublicJwk),
      teeRuntime: active.teeRuntimePublicJwk && active.teeRuntimeRecipientKeyId
        ? recipientMetadata(active.teeRuntimeRecipientKeyId, active.teeRuntimePublicJwk) : null,
      recovery: active.recoveryPublicJwk && active.recoveryRecipientKeyId
        ? recipientMetadata(active.recoveryRecipientKeyId, active.recoveryPublicJwk) : null,
    },
  };
}

function recipientMetadata(keyId: string, key: HostedRecipientPublicJwk) {
  return { keyId, alg: key.alg };
}

// jsonb_array_elements throws on JSON nulls, objects and scalars. Keep the
// original shape available to the readiness query when expanding an empty set.
const mlKem = "ml-kem-768-hkdf-sha256-aes-256-gcm";
const wrapMetadata = Prisma.sql`(
  SELECT CASE WHEN entry->>'recipient' IN (${Prisma.join(migrationRecipients)}) THEN entry->>'recipient' ELSE 'unknown' END AS recipient,
         CASE WHEN entry->>'kind' IN ('gcp-kms', ${mlKem}) THEN entry->>'kind' END AS kind,
         CASE WHEN jsonb_typeof(entry->'recipientKeyId') = 'string' AND length(entry->>'recipientKeyId') <= 1024
                AND entry->>'recipientKeyId' ~ '^[A-Za-z0-9_.:/+-]+$' THEN entry->>'recipientKeyId' END AS key_id
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(signed_envelope_json->'wraps') = 'array'
    THEN signed_envelope_json->'wraps' ELSE '[]'::jsonb END) AS entry
) AS wrap`;

export async function readHostedCryptoMigrationStatus(input: { prisma?: PrismaClient } = {}) {
  const metadata = readHostedWebCryptoConfigMetadata();
  const prisma = input.prisma ?? getPrisma();
  // A rotation or rewrap between aggregates must not produce a mixed readiness report.
  const [authorityCounts, recipientWrapCounts, [counts]] = await prisma.$transaction([
    prisma.$queryRaw<MigrationStatus["authorityCounts"]>`
      SELECT domain::text, status::text, signed_envelope_json #>> '{authoritySignature,alg}' AS alg, count(*)::float8 AS count
      FROM hosted_user_crypto_envelope GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    `,
    prisma.$queryRaw<MigrationStatus["recipientWrapCounts"]>`
      SELECT domain::text, status::text, recipient, kind, key_id AS "recipientKeyId", count(*)::float8 AS count
      FROM hosted_user_crypto_envelope CROSS JOIN LATERAL ${wrapMetadata}
      GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5
    `,
    prisma.$queryRaw<Omit<MigrationStatus["readiness"], "readyForHardCut" | "activeConfigReady">[]>`
      SELECT (count(*) FILTER (WHERE signed_envelope_json #>> '{authoritySignature,alg}' IS DISTINCT FROM 'GCP-KMS-ML-DSA-65'))::float8
               AS "readableNonMlDsaAuthorityCount",
             coalesce(sum(legacy_wraps), 0)::float8 AS "readableNonMlKemRecipientWrapCount",
             (count(*) FILTER (WHERE (domain IN ('control', 'device', 'ingress') AND has_domain_kms IS NOT TRUE)
                                  OR (domain IN ('ingress', 'runtime') AND has_automation IS NOT TRUE)))::float8
               AS "readableMissingRequiredWrapCount",
             (count(*) FILTER (WHERE jsonb_typeof(signed_envelope_json->'wraps') IS DISTINCT FROM 'array'
                                  OR signed_envelope_json->'wraps' = '[]'::jsonb OR malformed))::float8
               AS "readableMalformedEnvelopeCount",
             (count(*) FILTER (WHERE status = 'active' AND domain IN ('ingress', 'runtime') AND current_automation IS NOT TRUE))::float8
               AS "activeStaleAutomationWrapCount",
             (count(*) FILTER (WHERE status = 'decrypt_only' AND domain = 'runtime' AND legacy_wraps > 0))::float8
               AS "decryptOnlyRuntimeLegacyWrapCount"
      FROM hosted_user_crypto_envelope CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE kind IS DISTINCT FROM 'gcp-kms' AND kind IS DISTINCT FROM ${mlKem}) AS legacy_wraps,
               bool_or(kind = 'gcp-kms' AND recipient = concat('web-', domain::text, '-kms')) AS has_domain_kms,
               bool_or(kind = ${mlKem} AND recipient = 'cloudflare-automation-secret') AS has_automation,
               bool_or(recipient = 'unknown' OR kind IS NULL
                 OR ((kind = 'gcp-kms') <> (recipient IN ('web-control-kms', 'web-device-kms', 'web-ingress-kms')))) AS malformed,
               bool_and(key_id IS NOT DISTINCT FROM ${metadata.recipients.cloudflareAutomation.keyId}
                 AND kind IS NOT DISTINCT FROM ${mlKem}) FILTER (WHERE recipient = 'cloudflare-automation-secret') AS current_automation
        FROM ${wrapMetadata}
      ) AS wrap_summary
      WHERE status IN ('active', 'decrypt_only')
    `,
  ], { isolationLevel: "RepeatableRead" });

  const readiness = { ...counts, activeConfigReady: true as const };
  return migrationStatus.parse({
    ...metadata,
    authorityCounts,
    recipientWrapCounts,
    readiness: { ...readiness, readyForHardCut: readyForHardCut(readiness) },
  });
}

export async function runHostedCryptoMigrationOperation({ prisma, ...request }: MigrationRequest & { prisma?: PrismaClient }) {
  const { operation, limit, afterId } = migrationRequest.parse(request);
  const input = { prisma, limit, afterId };
  switch (operation) {
    case "resign-authority-batch": {
      const { resigned, conflicts, nextCursor } = await resignHostedDomainRootEnvelopesBatch(input);
      return { operation, resigned, conflicts, nextAfterId: nextCursor };
    }
    case "rotate-active-recipient-batch": {
      const { rotated, conflicts, nextCursor } = await rotateHostedDomainRootsToActiveRecipientBatch(input);
      return { operation, rotated, conflicts, nextAfterId: nextCursor };
    }
    case "rewrap-decrypt-only-runtime-batch":
    case "rewrap-kms-readable-batch": {
      const batch = operation === "rewrap-decrypt-only-runtime-batch"
        ? rewrapDecryptOnlyRuntimeHostedDomainRootsBatch : rewrapKmsReadableHostedDomainRootsToActiveRecipientsBatch;
      const { scanned, rewrapped, skipped, conflicts, nextAfterId } = await batch(input);
      return { operation, scanned, rewrapped, skipped, conflicts, nextAfterId };
    }
  }
}

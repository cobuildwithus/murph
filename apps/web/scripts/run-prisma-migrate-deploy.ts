import { createHash } from "node:crypto";
import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  verifyHostedWebMigrationOwner,
  withHostedWebMigrationOwner,
} from "./hosted-web-migration-owner";
import { verifyHostedWebSchemaContract } from "./hosted-web-schema-contract";

const CONFIG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOSTED_WEB_PRISMA_MIGRATIONS_DIR = path.join(CONFIG_DIR, "prisma", "migrations");
const KNOWN_POOLER_PORTS = new Set(["6432", "6543"]);
const SYSTEM_SSL_FILE_PARAMETERS = ["sslcert", "sslkey", "sslrootcert"] as const;

export const hostedWebPrismaPredeployDestructiveMigrationBaseline =
  "20260707170000_drop_stale_linq_recency_columns";

const hostedWebPrismaPredeployHistoricalMigrationIds = new Set([
  "2026040600_init",
  "20260425000000_drop_legacy_linq_control_plane",
  "20260425010000_drop_revnet_issuance",
  "20260426000000_hosted_member_pending_activation_timezone",
  "20260426010000_hosted_mailbox_workspace_groundwork",
  "20260426020000_hosted_mailbox_payload_hash",
  "2026042700_hosted_runtime_hard_cut",
  "20260428010000_drop_hosted_share_tables",
  "20260429020000_hosted_legal_consent",
  "20260501000000_hosted_user_crypto_envelopes",
  "20260501000001_hosted_user_crypto_envelope_hardening",
  "2026050100_device_connection_credentials_setup",
  "2026050101_device_connection_sources",
  "20260502000000_hosted_web_session",
  "2026050400_hosted_ai_usage_provider_request_outcome",
  "2026050401_hosted_ai_usage_sanitized_usage_metadata",
  "2026050402_device_oauth_session_metadata",
  "2026050403_linq_pending_participant_contact",
  "2026050500_device_sync_dirty_connection",
  "2026050501_stripe_checkout_email_authorization",
  "2026050502_hosted_ai_usage_allowance",
  "2026050503_pulse_trial_checkout_offer",
  "2026050601_hosted_ai_usage_limit_notice_sent",
  "2026050602_hosted_plan_switch_schedule_ref",
  "2026050801_device_webhook_trace_claim_token",
  "2026050802_device_connect_intent",
  "2026050900_hosted_web_session_row_cap_index",
  "2026051000_hosted_ai_usage_stripe_meter_skipped",
  "2026051900_device_connection_due_reconcile_sweep_idx",
  "2026052400_device_connection_refresh_lease",
  "2026052600_device_sync_dirty_payload",
  "2026052700_hosted_ingress_latency_trace",
  "2026052700_hosted_runtime_log_event_cooldown_index",
  "2026052800_hosted_signup_welcome_email_attempt",
  "2026060300_hosted_latency_milestones",
  "2026060501_device_sync_source_confirmed_backfill",
  "2026060900_hosted_latency_phase_breakdown",
  "2026061000_hosted_mailbox_consumed_seq",
  "2026061000_hosted_vault_share",
  "2026061001_hosted_ai_usage_turn_profile",
  "2026061500_hosted_ai_usage_token_pricing_basis",
  "2026061500_hosted_signup_notification_email_attempt",
  "2026061700_hosted_computer_use",
  "2026061800_hosted_family_plan",
  "2026062100_hosted_computer_single_member_profile",
  "2026062101_hosted_subscription_cancellation_email_sent",
  "20260622120000_connected_apps",
  "20260622190000_add_hosted_product_feedback",
  "20260623060000_hosted_workspace_inbox_media_retention_wake",
  "20260623120000_hosted_codex_auth_connection",
  "20260623170000_generalize_hosted_product_feedback",
  "20260623193000_hosted_product_feedback_summary",
  "20260624000000_clear_hosted_codex_auth_connected",
  "20260624090000_hosted_sensitive_action_challenge",
  "20260624120000_hosted_thread_routes",
  "20260624150000_hosted_sensitive_action_approval",
  "20260624200000_hosted_action_approval_return_contact_kind",
  "20260624210000_family_invite_telegram_username_lookup",
  "20260624230000_family_invite_email_lookup",
  "20260625000100_hosted_phone_calls",
  "2026062500_hosted_linq_observability",
  "2026062501_hosted_linq_egress_engagement",
  "20260625150000_hosted_action_approval_consumed_at",
  "20260626000000_linq_first_contact_admission_decision",
  "2026062600_computer_handoff_return_contact_kind",
  "20260626010000_linq_first_contact_admission_budget",
  "20260627210000_linq_first_contact_admission_drop_category",
  "20260627230000_hosted_linq_contact_card_share",
  "20260627230000_linq_first_contact_rejected_message_text",
  "20260628000000_linq_first_contact_scrub_rejected_message_text",
  "20260628010000_linq_first_contact_drop_rejected_message_text",
  "20260629160000_computer_handoff_viewport_session_hint",
  "20260630190000_hosted_linq_db_home_lines",
  "20260701040000_hosted_groups",
  "20260701050000_hosted_vault_share_drop_source",
  "20260701153000_hosted_vault_share_active_indexes",
  "20260703160000_device_oauth_session_consumed_at",
  "20260705120000_hosted_mailbox_item_consumed_at",
  "20260706120000_hosted_thread_container_participant",
  "20260706130000_hosted_group_join_offer",
  "20260706130000_hosted_growth_daily_snapshot",
  "20260707170000_drop_stale_linq_recency_columns",
  "20260707180000_hosted_vault_share_projection_scopes",
]);

// These cutovers depend on completed operational prerequisites and the exact reviewed SQL.
const hostedWebPrismaCutoverDigests = new Map([
  // Old Web game routes are unavailable until the replacement deploy is live.
  ["20261102230000_game_seat_storage", "4e0e426e22ebeda0969b90e91f0543dc1efcc33eaeb6eb24bf78e1397be18dff"],
  // All readable domain roots have been rotated before this constraint is installed.
  ["20261204000000_hosted_domain_root_authority_ml_dsa_65_only", "57018d60430bf5728f7a240eca59932295bdc9b1918781f0c9201226576657a1"],
]);

const hostedWebPrismaPredeployCompatibleMigrationReasons = new Map([
  [
    "20261208010000_drop_product_feedback_changelog_ids",
    // Web has neither read nor written these changelog ids since #5733.
    new Set(["DROP COLUMN"]),
  ],
  [
    "20261206160000_health_commitment_ends_on",
    // The partial index keeps one open-ended goal per idea. Old Web writes a null end, so its starts stay unique.
    new Set(["DROP INDEX"]),
  ],
  [
    "20261203220000_hosted_domain_root_authority_ml_dsa_65",
    // The replacement accepts every existing P-256 envelope and adds ML-DSA-65.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261130040000_game_everyone_photo_hidden",
    // Earlier writers omit the flag, so every profile keeps its photo on Everyone.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20261129230000_health_activity_kind_ride_hike",
    // Only widens the activity-kind cache to ride and hike; old rows and writers remain valid.
    // Replace atomically with NOT VALID, then validate without the metadata lock.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261126140000_health_post_game_scope",
    // The health_post table is tiny before launch, and this deploy rebuilds its feed index.
    new Set(["DROP INDEX"]),
  ],
  [
    "20261126120000_health_post_card_keys",
    // Earlier writers omit the keys and receive the same empty list as existing posts.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20261126060000_game_area_art_claims",
    // Zero released claims preserves existing fences. The status check only widens.
    new Set(["ADD COLUMN NOT NULL", "ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261119213000_game_place_art_story",
    // Only widens place art kinds to stories; old rows and writers remain valid.
    // Replace atomically with NOT VALID, then validate without the metadata lock.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261116210000_game_profile_not_for_me",
    // A constant empty-array default preserves existing rows and old writers.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20261115190000_linq_group_risk_ledger",
    // Widens leave reasons atomically; zero attempts and nullable status preserve
    // every old marker and insert. New-table constraints have no legacy writers.
    new Set(["ADD COLUMN NOT NULL", "ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261112080000_linq_group_leave_assistant_reason",
    // Only widens the existing bounded reasons; old rows and writers remain valid.
    // Replace atomically with NOT VALID, then validate without the metadata lock.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261107010000_game_reminder_every_day",
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20261106220000_game_reminders",
    // Constant defaults preserve existing rows and old writers.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20261102120000_hosted_cold_ingest_media",
    // Widens media_kind with integration-ingest and adds a check that only
    // constrains that new kind; every existing row and old writer stays valid.
    // Atomic NOT VALID replacement bounds the metadata lock before validation.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261021180000_game_heart_rate_entry",
    // Only widens photo/excuse to include heart_rate; all old rows and writers
    // remain valid. Atomic NOT VALID replacement bounds the metadata lock;
    // retained-row validation runs separately before new native writes.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20261008210000_linq_bounded_terminal_recovery",
    // Constant zero/empty-array defaults preserve existing rows and old inserts.
    // All other new fields are nullable; no recovery starts during migration.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20260915223000_hosted_runtime_legacy_import",
    // The new cursor/count fields have constant defaults, so existing rows and
    // old writers retain the empty-inventory shape before cutover begins.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20260915224500_hosted_runtime_upload_recovery",
    // All three new fields are nullable. The kind check only widens admission;
    // old writers produce the accepted all-null upload/key pair. The broad
    // ADD COLUMN scanner also matches the later pair check's IS NOT NULL.
    new Set(["ADD COLUMN NOT NULL", "DROP CONSTRAINT"]),
  ],
  [
    "20260915230000_hosted_runtime_media_registration",
    // A constant true default preserves existing registered/imported metadata;
    // only the new admission writer explicitly creates provisional false rows.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20260915234500_hosted_runtime_member_cutover",
    // Backend phase is a new column with a legacy default accepted by its
    // new check. Predeploy leaves legacy serving unchanged; campaign start is
    // a separate operation after compatible readers have converged.
    new Set(["ADD COLUMN NOT NULL", "ADD CONSTRAINT CHECK"]),
  ],
  [
    "20260915234600_hosted_runtime_rolling_campaign",
    // This replacement only widens the existing phase vocabulary. Old phase
    // values remain valid; predeploy does not start the rolling campaign.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260915234700_hosted_runtime_managed_snapshots",
    // Every new byte-verification field is nullable and the all-null old-writer
    // shape passes. The broad ADD COLUMN scanner also sees the later check.
    new Set(["ADD COLUMN NOT NULL", "ADD CONSTRAINT CHECK"]),
  ],
  [
    "20260916044500_hosted_runtime_member_enrollment",
    // The phase check widens to pending. The insert trigger grants no new
    // execution authority and changes ownership only after rolling begins;
    // both current and older creators remain valid in the legacy deploy window.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260916053000_hosted_runtime_late_sources",
    // The selection is nullable. Existing source rows receive the baseline
    // default accepted by the new check; predeploy changes no serving phase.
    new Set(["ADD COLUMN NOT NULL", "ADD CONSTRAINT CHECK"]),
  ],
  [
    "20260810010000_member_owned_device_provider_applications",
    // Both application-binding columns are introduced nullable in this same
    // migration, so every existing row has the accepted all-null shape. The
    // NOT VALID checks avoid a table scan while still enforcing the paired,
    // positive revision shape for every subsequent insert or update.
    new Set(["ADD CONSTRAINT CHECK"]),
  ],
  [
    "20260727040000_relax_hosted_usage_credit_detached_direct_proof",
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260810050000_relax_detached_automatic_refill_failure",
    // This replacement only admits the terminal, reference-free automatic
    // refill failure already accepted by the account-deletion owner.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260728030000_hosted_usage_referral_credit_entry_constraints",
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260729190000_composable_usage_referral_missions",
    // The replacement indexes are created first. Dropping the old indexes
    // only relaxes cardinality, so both the old and new application remain
    // valid throughout the Vercel deploy window.
    new Set(["DROP INDEX"]),
  ],
  [
    "20260730120000_hosted_capped_group_sponsorship",
    // The new sponsorship columns are nullable, so every old writer produces
    // the all-null shape accepted by the NOT VALID check. The replacement
    // active-payer index is created before the old, stricter index is dropped;
    // removing it only permits independent automatic refill purchases.
    new Set(["ADD CONSTRAINT CHECK", "DROP INDEX"]),
  ],
  [
    "20260807204000_non_expiring_starter_usage",
    // The replacement ledger checks are supersets of the existing checks:
    // every old writer remains valid, while the new Starter grant becomes an
    // ordinary positive grant. NOT VALID keeps the replacement lock bounded;
    // PostgreSQL still enforces both checks for every new row before the later
    // validation scan.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260809160000_add_hosted_family_max_plan_code",
    // Membership and invite assignments are already required by the Prisma
    // schema and every supported writer. Reasserting that contract here
    // replaces the superseded postdeploy migration, while each check only
    // widens the existing Pulse/Edge vocabulary with Max. Old writers remain
    // valid before, during, and after the transaction.
    new Set([
      "ADD CONSTRAINT CHECK",
      "ALTER COLUMN SET NOT NULL",
      "DROP CONSTRAINT",
    ]),
  ],
  [
    "20260810150000_hosted_usage_credit_grant_slot_release",
    // The insert trigger derives the new immutable grant identity from the
    // canonical entry before either NOT NULL check runs, so the prior writer
    // remains valid throughout the Vercel deploy window.
    new Set(["ALTER COLUMN SET NOT NULL"]),
  ],
  [
    "20260821120000_hosted_group_sponsorship_fifty_cap",
    // The replacement check is a strict superset of the existing cap set.
    // Old writers remain valid, while predeploy makes the new $50 value safe
    // before a new Web build can present or persist it.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
  [
    "20260910210000_require_hosted_phone_call_encrypted_private_content",
    // Every supported phone writer already supplies a nonempty encrypted brief
    // and never writes plaintext. Validate the completed hosted deletion before
    // removing readers; retain legacy columns through the old reader drain.
    new Set(["ADD CONSTRAINT CHECK", "ALTER COLUMN SET NOT NULL"]),
  ],
  [
    "20261125120000_clinical_record_message_mode",
    // Both new member columns have constant defaults for every existing writer.
    new Set(["ADD COLUMN NOT NULL"]),
  ],
  [
    "20260922170000_hosted_sponsorship_topup_margin",
    // A strict expansion from the historical $5 grant to $4 or $5 grants.
    // Preserve old writers and frozen purchases before deploying the new catalog.
    new Set(["ADD CONSTRAINT CHECK", "DROP CONSTRAINT"]),
  ],
]);

// Negotiation adds a status and reserves its pair without changing any old
// status/roster combination. Exempt only these exact constraint replacements;
// another check or drop in the same migration must still fail closed.
const gameNegotiationCompatibleStatements = new Set([
  'ALTER TABLE "game" DROP CONSTRAINT IF EXISTS "game_status_check"',
  `ALTER TABLE "game" ADD CONSTRAINT "game_status_check" CHECK ("status" IN ('invited', 'negotiating', 'live', 'settled', 'void')) NOT VALID`,
  'ALTER TABLE "game" DROP CONSTRAINT IF EXISTS "game_live_roster_check"',
  `ALTER TABLE "game" ADD CONSTRAINT "game_live_roster_check" CHECK (("live_roster_key" IS NULL) = ("status" NOT IN ('negotiating', 'live'))) NOT VALID`,
]);

// Retire only the redundant roster guards; old writers remain valid while
// the nullable column survives until postdeploy cleanup.
const gameManyPerPairCompatibleStatements = new Set([
  'ALTER TABLE "game" DROP CONSTRAINT IF EXISTS "game_live_roster_check"',
  'DROP INDEX IF EXISTS "game_live_roster_key_key"',
]);

// V1 only widens existing checks. No other constraint changes are exempt.
const gameV1CompatibleStatements = new Set([
  'ALTER TABLE "game" DROP CONSTRAINT "game_length_days_check"',
  'ALTER TABLE "game" ADD CONSTRAINT "game_length_days_check" CHECK ("length_days" BETWEEN 1 AND 365) NOT VALID',
  'ALTER TABLE "game_entry" DROP CONSTRAINT "game_entry_attempt_check"',
  `ALTER TABLE "game_entry" ADD CONSTRAINT "game_entry_attempt_check" CHECK ("kind" IN ('photo', 'heart_rate', 'words', 'route', 'reps', 'excuse') AND "attempt" BETWEEN 0 AND 2 AND ("attempt" = 0) = ("kind" = 'excuse')) NOT VALID`,
]);

// Change photo: the share's primary key moves to its already unique storage
// key, which the next statement adopts. Live code reads share rows by column.
const gameProgressShareAttemptsCompatibleStatements = new Set([
  'ALTER TABLE "game_progress_share" DROP CONSTRAINT "game_progress_share_pkey"',
]);

// The former required claim satisfies the browser branch for all legacy writes.
// Only this widening and the matching native binding can deploy before readers.
const clinicalNativeReturnExpansion = [
  'ALTER TABLE "clinical_record_oauth_session"',
  'ALTER COLUMN "connect_intent_claim_hash" DROP NOT NULL,',
  'ADD COLUMN "app_return" TEXT,',
  'ADD CONSTRAINT "clinical_record_oauth_session_return_binding" CHECK (',
  '("app_return" IS NULL AND "connect_intent_claim_hash" IS NOT NULL) OR',
  `("app_return" IS NOT NULL AND "app_return" IN ('ios', 'ios-dev') AND "connect_intent_claim_hash" IS NULL)`,
  ') NOT VALID',
].join(" ");

// Existing profiles and older writers use the default none/null/null cover. NOT VALID
// enforces the shape on future writes without scanning the profile table during deploy.
const healthProfileCoverExpansion = [
  "ALTER TABLE \"game_profile\"",
  "ADD COLUMN \"cover_kind\" TEXT NOT NULL DEFAULT 'none',",
  "ADD COLUMN \"cover_photo_key\" TEXT,",
  "ADD COLUMN \"cover_art\" TEXT,",
  "ADD CONSTRAINT \"game_profile_cover_check\" CHECK (",
  "(cover_kind = 'none' AND cover_photo_key IS NULL AND cover_art IS NULL) OR",
  "(cover_kind = 'photo' AND cover_photo_key IS NOT NULL AND cover_art IS NULL) OR",
  "(cover_kind = 'art' AND cover_photo_key IS NULL AND cover_art IS NOT NULL AND cover_art IN ('leaf','cream','ink','gold'))",
  ") NOT VALID",
].join(" ");

// Existing rows and writers take the photo default. The live-slot index replaces the post-only index.
const healthPrivateImageExpansion = new Set([
  [
    'ALTER TABLE "health_post_attachment"',
    `ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'photo' CHECK ("kind" IN ('photo', 'painting')),`,
    'ADD COLUMN "image_key" TEXT,',
    'ADD COLUMN "migration_image_key" TEXT,',
    'ALTER COLUMN "storage_key_encrypted" DROP NOT NULL',
  ].join(" "),
  'DROP INDEX "health_post_attachment_post_id_key"',
]);

// Both medal tables keep their primary keys during the Images expansion.
const medalPrivateImageExpansion = new Set([
  'ALTER TABLE "game_progress_share_photo" ADD COLUMN "image_key" TEXT',
  'CREATE UNIQUE INDEX "game_progress_share_photo_image_key_key" ON "game_progress_share_photo" ("image_key")',
  'ALTER TABLE "game_progress_share" ADD COLUMN "image_key" TEXT',
  'CREATE UNIQUE INDEX "game_progress_share_image_key_key" ON "game_progress_share" ("image_key")',
]);

// Old ready rows and writers keep bytes. New writes carry exactly one kind-specific payload.
const placeArtPrivateImageExpansion = new Set([
  [
    'ALTER TABLE "game_place_art"',
    'ADD COLUMN "image_key" TEXT,',
    'ADD COLUMN "story_json" TEXT,',
    'DROP CONSTRAINT "game_place_art_ready_bytes_check",',
    'ADD CONSTRAINT "game_place_art_payload_check" CHECK (',
    "num_nonnulls(bytes, image_key, story_json) = CASE WHEN status = 'ready' THEN 1 ELSE 0 END",
    "AND (image_key IS NULL OR kind IN ('poster', 'map'))",
    "AND (story_json IS NULL OR kind = 'story')",
    ") NOT VALID",
  ].join(" "),
  'CREATE UNIQUE INDEX "game_place_art_image_key_key" ON "game_place_art" ("image_key")',
]);

// Every legacy position satisfies this widening. Keep the nonnegative check on writes.
const workingOnPositionExpansion = [
  "ALTER TABLE health_working_on DROP CONSTRAINT health_working_on_position_check,",
  "ADD CONSTRAINT health_working_on_position_check CHECK (position >= 0) NOT VALID",
].join(" ");

const incompatiblePredeploySqlPatterns = [
  {
    label: "ADD CONSTRAINT CHECK",
    pattern: /\bADD\s+CONSTRAINT\b[\s\S]{0,480}?\bCHECK\s*\(/iu,
  },
  {
    label: "ADD COLUMN NOT NULL",
    pattern: /\bADD\s+COLUMN\b[\s\S]{0,240}?\bNOT\s+NULL\b/iu,
  },
  { label: "DROP COLUMN", pattern: /\bDROP\s+COLUMN\b/iu },
  { label: "DROP CONSTRAINT", pattern: /\bDROP\s+CONSTRAINT\b/iu },
  { label: "DROP INDEX", pattern: /\bDROP\s+INDEX\b/iu },
  { label: "DROP TABLE", pattern: /\bDROP\s+TABLE\b/iu },
  { label: "DROP TYPE", pattern: /\bDROP\s+TYPE\b/iu },
  { label: "DROP VIEW", pattern: /\bDROP\s+(?:MATERIALIZED\s+)?VIEW\b/iu },
  { label: "RENAME COLUMN", pattern: /\bRENAME\s+COLUMN\b/iu },
  { label: "RENAME TABLE", pattern: /\bALTER\s+TABLE\b[\s\S]*?\bRENAME\s+TO\b/iu },
  {
    label: "ALTER COLUMN SET NOT NULL",
    pattern: /\bALTER\s+COLUMN\b[\s\S]{0,240}?\bSET\s+NOT\s+NULL\b/iu,
  },
  {
    label: "ALTER COLUMN TYPE",
    pattern: /\bALTER\s+COLUMN\b[\s\S]{0,240}?\b(?:SET\s+DATA\s+)?TYPE\b/iu,
  },
] as const;

export const hostedWebPrismaMigrateDeployCommand = {
  command: resolvePnpmCommand(),
  args: ["--dir", "apps/web", "exec", "prisma", "migrate", "deploy"],
} as const;

export type HostedWebMigrationEnvironment = Record<string, string | undefined>;

export type HostedWebMigrationRunner = (
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
) => Promise<void>;

export interface HostedWebPrismaMigrateDeployOptions {
  prismaMigrationsDir?: string;
  verifyMigrationOwner?: (databaseUrl: string) => Promise<void>;
  verifySchemaContract?: (databaseUrl: string) => Promise<void>;
}

export interface HostedWebMigrationDatabaseUrl {
  source: "DIRECT_DATABASE_URL" | "DATABASE_URL";
  url: string;
}

export interface HostedWebPredeployDestructiveMigration {
  migrationId: string;
  reason: string;
  sqlPath: string;
}

export function resolveHostedWebMigrationDatabaseUrl(
  environment: HostedWebMigrationEnvironment,
): HostedWebMigrationDatabaseUrl {
  const directDatabaseUrl = nonEmptyEnv(environment.DIRECT_DATABASE_URL);

  if (directDatabaseUrl !== undefined) {
    const normalizedDirectDatabaseUrl =
      normalizeHostedWebMigrationDatabaseUrl(directDatabaseUrl);
    assertDirectMigrationDatabaseUrl(
      normalizedDirectDatabaseUrl,
      "DIRECT_DATABASE_URL",
    );
    return { source: "DIRECT_DATABASE_URL", url: normalizedDirectDatabaseUrl };
  }

  if (shouldRequireDirectDatabaseUrl(environment)) {
    throw new Error(
      "DIRECT_DATABASE_URL is required for hosted web production migrations. Set it to the direct Postgres endpoint, not the pooled runtime DATABASE_URL.",
    );
  }

  const databaseUrl = nonEmptyEnv(environment.DATABASE_URL);
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required when DIRECT_DATABASE_URL is not set.");
  }

  assertDirectMigrationDatabaseUrl(databaseUrl, "DATABASE_URL");
  return {
    source: "DATABASE_URL",
    url: normalizeHostedWebMigrationDatabaseUrl(databaseUrl),
  };
}

export function normalizeHostedWebMigrationDatabaseUrl(databaseUrl: string): string {
  let parsed: URL;

  try {
    parsed = new URL(databaseUrl);
  } catch {
    return databaseUrl;
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return databaseUrl;
  }

  for (const key of SYSTEM_SSL_FILE_PARAMETERS) {
    if (parsed.searchParams.get(key) === "system") {
      parsed.searchParams.delete(key);
    }
  }

  return parsed.toString();
}

export function assertDirectMigrationDatabaseUrl(
  databaseUrl: string,
  source: "DIRECT_DATABASE_URL" | "DATABASE_URL",
): void {
  let parsed: URL;

  try {
    parsed = new URL(databaseUrl);
  } catch {
    return;
  }

  if (
    (parsed.protocol === "postgres:" || parsed.protocol === "postgresql:") &&
    KNOWN_POOLER_PORTS.has(parsed.port)
  ) {
    throw new Error(
      `${source} points at known pooled Postgres port ${parsed.port}; use the direct database endpoint for Prisma migrations.`,
    );
  }
}

export async function runHostedWebPrismaMigrateDeploy(
  environment: HostedWebMigrationEnvironment = process.env,
  runCommand: HostedWebMigrationRunner = runCommandInherited,
  options: HostedWebPrismaMigrateDeployOptions = {},
): Promise<void> {
  await assertHostedWebPrismaPredeployMigrationsAreExpandOnly(
    options.prismaMigrationsDir,
  );

  const migrationDatabaseUrl = resolveHostedWebMigrationDatabaseUrl(environment);
  const ownerDatabaseUrl = withHostedWebMigrationOwner(migrationDatabaseUrl.url);
  await (options.verifyMigrationOwner ?? verifyHostedWebMigrationOwner)(
    ownerDatabaseUrl,
  );
  console.log(`Applying hosted web Prisma migrations with ${migrationDatabaseUrl.source}.`);
  const childEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    ...environment,
    DATABASE_URL: ownerDatabaseUrl,
  };
  if (migrationDatabaseUrl.source === "DIRECT_DATABASE_URL") {
    childEnvironment.DIRECT_DATABASE_URL = ownerDatabaseUrl;
  }

  await runCommand(
    hostedWebPrismaMigrateDeployCommand.command,
    hostedWebPrismaMigrateDeployCommand.args,
    childEnvironment,
  );
  await (options.verifySchemaContract ?? verifyHostedWebSchemaContract)(ownerDatabaseUrl);
}

export async function assertHostedWebPrismaPredeployMigrationsAreExpandOnly(
  migrationsDir = HOSTED_WEB_PRISMA_MIGRATIONS_DIR,
): Promise<void> {
  const destructiveMigrations =
    await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

  if (destructiveMigrations.length === 0) {
    return;
  }

  const summary = destructiveMigrations
    .map((migration) => `${migration.migrationId} (${migration.reason})`)
    .join(", ");

  throw new Error(
    `Destructive or incompatible hosted web Prisma migration(s) cannot run in the predeploy Prisma path outside the frozen hosted web migration history set ending at ${hostedWebPrismaPredeployDestructiveMigrationBaseline}: ${summary}. Use an expand/backfill/switch/final-cleanup sequence; only final cleanup SQL belongs in apps/web/prisma/contract-migrations after production promotion.`,
  );
}

export async function findHostedWebPrismaPredeployDestructiveMigrations(
  migrationsDir = HOSTED_WEB_PRISMA_MIGRATIONS_DIR,
): Promise<HostedWebPredeployDestructiveMigration[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const violations: HostedWebPredeployDestructiveMigration[] = [];

  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      hostedWebPrismaPredeployHistoricalMigrationIds.has(entry.name)
    ) {
      continue;
    }

    const sqlPath = path.join(migrationsDir, entry.name, "migration.sql");
    const sql = await readFile(sqlPath, "utf8");
    const cutoverDigest = hostedWebPrismaCutoverDigests.get(entry.name);
    if (cutoverDigest && createHash("sha256").update(sql).digest("hex") === cutoverDigest) continue;
    const sqlStatements = splitSqlStatements(sql)
      .filter(statement => entry.name !== "20261205120000_place_art_private_images"
        || !placeArtPrivateImageExpansion.has(statement.replace(/\s+/gu, " ").trim()))
      .filter(statement => entry.name !== "20261204120000_medal_private_images"
        || !medalPrivateImageExpansion.has(statement.replace(/\s+/gu, " ").trim()))
      .filter(statement => entry.name !== "20261203140000_health_private_images"
        || !healthPrivateImageExpansion.has(statement.replace(/\s+/gu, " ").trim()))
      .filter((statement) => entry.name !== "20261129120000_health_working_on_positions"
        || statement.replace(/\s+/gu, " ").trim() !== workingOnPositionExpansion)
      .filter((statement) => entry.name !== "20261127130000_health_profile"
        || statement.replace(/\s+/gu, " ").trim() !== healthProfileCoverExpansion)
      .filter((statement) => entry.name !== "20261124120000_clinical_native_return"
        || statement.replace(/\s+/gu, " ").trim() !== clinicalNativeReturnExpansion)
      .filter((statement) => entry.name !== "20261022071000_game_negotiation"
        || !gameNegotiationCompatibleStatements.has(statement.replace(/\s+/gu, " ").trim()))
      .filter((statement) => entry.name !== "20261022220000_game_v1"
        || !gameV1CompatibleStatements.has(statement.replace(/\s+/gu, " ").trim()))
      .filter((statement) => entry.name !== "20261101230000_game_many_per_pair"
        || !gameManyPerPairCompatibleStatements.has(statement.replace(/\s+/gu, " ").trim()))
      .filter((statement) => entry.name !== "20261119200000_game_progress_share_attempts"
        || !gameProgressShareAttemptsCompatibleStatements.has(statement.replace(/\s+/gu, " ").trim()));
    const compatibleReasons =
      hostedWebPrismaPredeployCompatibleMigrationReasons.get(entry.name);
    const destructivePattern = incompatiblePredeploySqlPatterns.find(
      ({ label, pattern }) =>
        !compatibleReasons?.has(label)
        && sqlStatements.some((statement) => pattern.test(statement)),
    );

    if (destructivePattern !== undefined) {
      violations.push({
        migrationId: entry.name,
        reason: destructivePattern.label,
        sqlPath,
      });
    }
  }

  return violations;
}

async function main(): Promise<void> {
  loadHostedWebEnvFiles();
  await runHostedWebPrismaMigrateDeploy();
}

function loadHostedWebEnvFiles(): void {
  if (process.env.MURPH_PRISMA_SKIP_ENV_FILES === "1") return;
  for (const envPath of [".env.local", ".env"]) {
    const absoluteEnvPath = path.join(CONFIG_DIR, envPath);

    if (existsSync(absoluteEnvPath)) {
      process.loadEnvFile(absoluteEnvPath);
    }
  }
}

function shouldRequireDirectDatabaseUrl(environment: HostedWebMigrationEnvironment): boolean {
  return (
    environment.MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS === "1" ||
    (environment.VERCEL === "1" && environment.VERCEL_ENV === "production")
  );
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let statement = "";
  let index = 0;

  while (index < sql.length) {
    const character = sql[index];
    const nextCharacter = sql[index + 1];

    if (character === "-" && nextCharacter === "-") {
      statement += " ";
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") {
        index += 1;
      }
      continue;
    }

    if (character === "/" && nextCharacter === "*") {
      statement += " ";
      index = skipSqlBlockComment(sql, index + 2);
      continue;
    }

    if (character === "'" || character === '"') {
      const end = findQuotedSqlTokenEnd(sql, index, character);
      statement += sql.slice(index, end);
      index = end;
      continue;
    }

    if (character === "$") {
      const delimiter = readDollarQuoteDelimiter(sql, index);
      if (delimiter !== undefined) {
        const bodyStart = index + delimiter.length;
        const bodyEnd = sql.indexOf(delimiter, bodyStart);
        const end = bodyEnd === -1 ? sql.length : bodyEnd + delimiter.length;
        statement += sql.slice(index, end);
        index = end;
        continue;
      }
    }

    if (character === ";") {
      if (statement.trim().length > 0) {
        statements.push(statement);
      }
      statement = "";
      index += 1;
      continue;
    }

    statement += character;
    index += 1;
  }

  if (statement.trim().length > 0) {
    statements.push(statement);
  }

  return statements;
}

function skipSqlBlockComment(sql: string, start: number): number {
  let depth = 1;
  let index = start;

  while (index < sql.length && depth > 0) {
    if (sql[index] === "/" && sql[index + 1] === "*") {
      depth += 1;
      index += 2;
      continue;
    }

    if (sql[index] === "*" && sql[index + 1] === "/") {
      depth -= 1;
      index += 2;
      continue;
    }

    index += 1;
  }

  return index;
}

function findQuotedSqlTokenEnd(
  sql: string,
  start: number,
  quote: "'" | '"',
): number {
  const prefix = sql[start - 1];
  const characterBeforePrefix = sql[start - 2];
  const usesBackslashEscapes =
    quote === "'"
    && (prefix === "E" || prefix === "e")
    && (characterBeforePrefix === undefined
      || !/[A-Za-z0-9_$]/u.test(characterBeforePrefix));
  let index = start + 1;

  while (index < sql.length) {
    if (usesBackslashEscapes && sql[index] === "\\") {
      index += 2;
      continue;
    }

    if (sql[index] !== quote) {
      index += 1;
      continue;
    }

    if (sql[index + 1] === quote) {
      index += 2;
      continue;
    }

    return index + 1;
  }

  return sql.length;
}

function readDollarQuoteDelimiter(sql: string, start: number): string | undefined {
  const previousCharacter = sql[start - 1];
  if (previousCharacter !== undefined && /[A-Za-z0-9_$]/u.test(previousCharacter)) {
    return undefined;
  }

  return /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sql.slice(start))?.[0];
}

function runCommandInherited(
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: resolveRepoRoot(),
      env: environment,
      stdio: "inherit",
    } satisfies SpawnOptions);

    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} ${args.join(" ")} failed with ${formatExitStatus(code, signal)}.`));
    });
  });
}

function resolveRepoRoot(): URL {
  return new URL("../../../", import.meta.url);
}

function resolvePnpmCommand(): string {
  return process.platform === "win32" ? "pnpm.cmd" : "pnpm";
}

function formatExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) {
    return `exit code ${code}`;
  }

  return signal === null ? "unknown status" : `signal ${signal}`;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, test, vi } from "vitest";

import {
  assertHostedWebMigrationOwner,
  hostedWebMigrationOwnerRole,
  withHostedWebMigrationOwner,
} from "../scripts/hosted-web-migration-owner";
import {
  applyHostedWebContractMigrations,
  listHostedWebContractMigrations,
  runHostedWebProductionContractMigrationsIfNeeded,
  shouldRunHostedWebProductionContractMigrations,
  type HostedWebContractMigrationClient,
  type HostedWebContractMigration,
} from "../scripts/run-production-contract-migrations";
import {
  resolveVercelProductionAliasSha,
  verifyCurrentVercelProductionDeployment,
  verifyVercelProductionDeployment,
  verifyVercelProductionDeploymentProtection,
} from "../scripts/resolve-vercel-production-alias-sha";
import {
  prepareHostedWebPrismaClientForBuild,
} from "../scripts/prepare-prisma-client-for-build";
import {
  assertHostedGroupFundingRecoveryConfiguration,
  hostedRuntimeLogProductionMigrationCommand,
  hostedWebProductionLinqLineSyncCommand,
  hostedWebProductionMigrationCommand,
  hostedWebProductionPrismaGenerateCommand,
  runHostedWebProductionMigrationsIfNeeded,
  shouldRunHostedWebProductionMigrations,
  type HostedWebProductionMigrationEnvironment,
} from "../scripts/run-production-migrations";
import {
  assertHostedWebPrismaPredeployMigrationsAreExpandOnly,
  findHostedWebPrismaPredeployDestructiveMigrations,
  hostedWebPrismaMigrateDeployCommand,
  hostedWebPrismaPredeployDestructiveMigrationBaseline,
  normalizeHostedWebMigrationDatabaseUrl,
  runHostedWebPrismaMigrateDeploy,
  resolveHostedWebMigrationDatabaseUrl,
  type HostedWebMigrationEnvironment,
} from "../scripts/run-prisma-migrate-deploy";

import {
  assertHostedWebSchemaContract,
  findMissingHostedWebSchemaObjects,
  readHostedWebSchemaContract,
  type HostedWebSchemaContract,
} from "../scripts/hosted-web-schema-contract";

const appTestDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(appTestDir, "..");
test("accepts the recap migrations through the unchanged expand-only guard", async () => {
  const migrationsDir = await mkdtemp(path.join(tmpdir(), "synthetic-recap-migrations-"));
  try {
    for (const id of ["20261110230000_game_recap_retirement", "20261111001000_recap_media_admission"]) {
      await writeMigrationSql(migrationsDir, id, await readFile(path.join(appRoot, "prisma/migrations", id, "migration.sql"), "utf8"));
    }
    await assertHostedWebPrismaPredeployMigrationsAreExpandOnly(migrationsDir);
  } finally {
    await rm(migrationsDir, { recursive: true, force: true });
  }
});

const normalizeShellContinuations = (source: string): string =>
  source.replace(/\\\r?\n[\t ]*/gu, " ");
const productionVercelEnvRun =
  /vercel env run[^\n]*(?:--environment(?:=|\s+)|-e(?:=|\s+))production/u;

describe("hosted web production migration guard", () => {
  test("stops local work before production-secret maintenance", async () => {
    const repoRoot = path.resolve(appRoot, "..", "..");
    const scriptPaths = (await readdir(path.join(appRoot, "scripts")))
      .filter((entry) => entry.endsWith(".ts"))
      .map((entry) => path.join(appRoot, "scripts", entry));
    const operatorSurfaces = [
      path.join(appRoot, "README.md"),
      path.join(repoRoot, "docs", "hosted-linq-db-home-lines-migration.md"),
      ...scriptPaths,
    ];

    assert.match(
      normalizeShellContinuations(String.raw`vercel env run \
        --environment=production -- command`),
      productionVercelEnvRun,
      "the guard must detect production commands split across a shell continuation",
    );

    for (const surfacePath of operatorSurfaces) {
      const surface = await readFile(surfacePath, "utf8");
      assert.doesNotMatch(
        normalizeShellContinuations(surface),
        productionVercelEnvRun,
        `${path.relative(repoRoot, surfacePath)} must not read production secrets into a local command`,
      );
    }

    const securityPolicy = await readFile(
      path.join(repoRoot, "agent-docs", "SECURITY.md"),
      "utf8",
    );
    assert.match(securityPolicy, /### Local production-secret stop boundary/u);
    assert.match(securityPolicy, /stop before\s+implementation or execution/u);
    assert.match(securityPolicy, /discuss the decision with the user/u);

    const webReadme = await readFile(path.join(appRoot, "README.md"), "utf8");
    assert.match(webReadme, /### Production-secret boundary for maintenance/u);
    assert.match(webReadme, /Vercel\s+Sensitive values/u);
    assert.match(
      webReadme,
      /Local agents and local commands must treat every production secret value/u,
    );
    assert.match(webReadme, /stop before implementation or execution/u);
    assert.match(webReadme, /discuss the decision with the user/u);
    assert.doesNotMatch(webReadme, /secrets\.HOSTED_WEB_DIRECT_DATABASE_URL/u);
    assert.doesNotMatch(
      webReadme,
      /task-specific step in the existing `Hosted Web Contract Migrations` workflow/u,
    );
    assert.doesNotMatch(
      webReadme,
      /production\s+environment\s+wrapper\s+shown\s+by\s+the\s+script's\s+`--help`/u,
    );

    const phoneCallMigration = webReadme.match(
      /### Hosted phone-call private-content migration\n(?<section>[\s\S]*?)(?=\n#{1,3} )/u,
    )?.groups?.section;
    assert.ok(phoneCallMigration, "the phone-call migration guide must remain present");
    assert.match(phoneCallMigration, /no approved local execution path/u);
    assert.match(phoneCallMigration, /20260910210000_require_hosted_phone_call_encrypted_private_content/u);
    assert.match(phoneCallMigration, /before[^.]*merge[^.]*deploy/iu);
    assert.match(phoneCallMigration, /deployment-pinned[^.]*Workflows/iu);
    assert.doesNotMatch(phoneCallMigration, /privacy:backfill-phone-calls/u);

    const linqGuide = await readFile(
      path.join(repoRoot, "docs", "hosted-linq-db-home-lines-migration.md"),
      "utf8",
    );
    const linqDeployOrder = linqGuide.match(
      /## Deploy Order\n(?<section>[\s\S]*?)(?=\n## )/u,
    )?.groups?.section;
    assert.ok(linqDeployOrder, "the Linq deploy-order guide must remain present");
    assert.match(linqDeployOrder, /no\s+approved local execution path/u);
    assert.match(linqDeployOrder, /to the user before implementation\s+or execution/u);
    const linqStopIndex = linqDeployOrder.search(/Stop before any production migration/u);
    assert.ok(linqStopIndex >= 0, "the Linq guide must contain its stop gate");
    for (const productionAction of [
      /may deploy through the\s+normal production web build path/u,
      /aggregate-only dry run/u,
      /freeze rollbacks/u,
      /production alias/u,
    ]) {
      const productionActionIndex: number = linqDeployOrder.search(productionAction);
      assert.ok(
        productionActionIndex > linqStopIndex,
        `the Linq stop gate must precede ${productionAction}`,
      );
    }
  });

  test("renders the production-secret boundary in changed script help", () => {
    const repoRoot = path.resolve(appRoot, "..", "..");
    const helpExpectations = [
      {
        path: "apps/web/scripts/backfill-hosted-thread-route-account-projections.ts",
        productionOwner: /no approved local production execution path/u,
        requiresDiscussion: true,
      },
      {
        path: "apps/web/scripts/backfill-hosted-vault-share-recent-date-generations.ts",
        productionOwner: /no approved local production execution path/u,
        requiresDiscussion: true,
      },
      {
        path: "apps/web/scripts/prepare-app-review-member.ts",
        productionOwner: /authenticated same-origin hosted Ops route/u,
        requiresDiscussion: false,
      },
    ];

    for (const expectation of helpExpectations) {
      const result = spawnSync(
        "pnpm",
        [
          "exec",
          "tsx",
          "--tsconfig",
          "apps/web/tsconfig.json",
          expectation.path,
          "--help",
        ],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: process.env,
        },
      );

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Local\/test usage from the repository root/u);
      assert.match(result.stdout, /approved non-production DATABASE_URL/u);
      assert.match(result.stdout, expectation.productionOwner);
      if (expectation.requiresDiscussion) {
        assert.match(
          result.stdout,
          /Stop before\s+production work and discuss the required operation and execution owner with\s+the user/u,
        );
        assert.match(
          result.stdout,
          /Do not retrieve or inject production secrets locally/u,
        );
        assert.doesNotMatch(
          result.stdout,
          /Hosted Web Contract Migrations workflow/u,
        );
      }
      assert.doesNotMatch(result.stdout, /Perform production writes/u);
      assert.doesNotMatch(
        normalizeShellContinuations(result.stdout),
        productionVercelEnvRun,
      );
    }
  });

  test("runs only for main-branch Vercel production deploys", () => {
    const runnable: HostedWebProductionMigrationEnvironment = {
      VERCEL: "1",
      VERCEL_ENV: "production",
      VERCEL_GIT_COMMIT_REF: "main",
    };

    assert.equal(shouldRunHostedWebProductionMigrations(runnable), true);

    const skippedEnvironments: HostedWebProductionMigrationEnvironment[] = [
      {},
      { NODE_ENV: "development" },
      { CI: "1" },
      { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "main" },
      { VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "feature" },
      { VERCEL: "0", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" },
      { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" },
    ];

    for (const environment of skippedEnvironments) {
      assert.equal(shouldRunHostedWebProductionMigrations(environment), false);
    }
  });

  test("skips without invoking Prisma outside the gated deploy environment", async () => {
    const skippedEnvironments: HostedWebProductionMigrationEnvironment[] = [
      {},
      { NODE_ENV: "development" },
      { CI: "1" },
      { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "main" },
      { VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "feature" },
    ];

    for (const environment of skippedEnvironments) {
      let commandRan = false;

      const result = await runHostedWebProductionMigrationsIfNeeded(environment, async () => {
        commandRan = true;
      });

      assert.equal(result, "skipped");
      assert.equal(commandRan, false);
    }
  });

  test("preflights the session key and runs production commands without operator Vercel credentials", async () => {
    const calls: Array<{ args: readonly string[]; command: string }> = [];
    const environment = {
      HOSTED_APP_SESSION_HMAC_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
      HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://join.example.test",
      VERCEL: "1",
      VERCEL_ENV: "production",
      VERCEL_GIT_COMMIT_REF: "main",
    };

    const result = await runHostedWebProductionMigrationsIfNeeded(
      environment,
      async (command, args) => {
        calls.push({ args, command });
      },
    );

    assert.equal(result, "ran");
    assert.deepEqual(calls, [
      {
        command: hostedRuntimeLogProductionMigrationCommand.command,
        args: ["--dir", "apps/web", "runtime-logs:migrate:deploy"],
      },
      {
        command: hostedWebProductionMigrationCommand.command,
        args: ["--dir", "apps/web", "prisma:migrate:deploy"],
      },
      {
        command: hostedWebProductionPrismaGenerateCommand.command,
        args: ["--dir", "apps/web", "prisma:generate"],
      },
      {
        command: hostedWebProductionLinqLineSyncCommand.command,
        args: ["--dir", "apps/web", "linq:sync-lines", "--", "--skip-provider-inventory"],
      },
    ]);
  });

  test("preflights the canonical session key before migrations", async () => {
    let commands = 0;
    await assert.rejects(
      () => runHostedWebProductionMigrationsIfNeeded(
        { VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", HOSTED_APP_SESSION_HMAC_KEY: "not-canonical" },
        async () => { commands += 1; },
      ),
      /HOSTED_APP_SESSION_HMAC_KEY/u,
    );
    assert.equal(commands, 0);
  });

  test("preflights a signed funding recovery URL on the configured origin", () => {
    assert.doesNotThrow(() => assertHostedGroupFundingRecoveryConfiguration({
      HOSTED_APP_SESSION_HMAC_KEY:
        "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
      HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://join.example.test",
    }));
  });

  test.each([
    [
      "missing",
      undefined,
      /hosted public base URL is required/u,
    ],
    [
      "malformed",
      "https://[invalid",
      /Invalid URL/u,
    ],
    [
      "pathful",
      "https://join.example.test/app",
      /must not include a path/u,
    ],
    [
      "non-HTTPS",
      "http://localhost:3000",
      /must use HTTPS/u,
    ],
  ])("rejects a %s funding recovery origin before migrations", (
    _label,
    publicBaseUrl,
    expected,
  ) => {
    assert.throws(
      () => assertHostedGroupFundingRecoveryConfiguration({
        HOSTED_APP_SESSION_HMAC_KEY:
          "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
        ...(publicBaseUrl
          ? { HOSTED_ONBOARDING_PUBLIC_BASE_URL: publicBaseUrl }
          : {}),
      }),
      expected,
    );
  });

  test("rejects an unusable funding recovery signing authority", () => {
    assert.throws(
      () => assertHostedGroupFundingRecoveryConfiguration({
        HOSTED_APP_SESSION_HMAC_KEY: "not-canonical",
        HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://join.example.test",
      }),
      /HOSTED_APP_SESSION_HMAC_KEY/u,
    );
  });

  test("reuses the Prisma client only after the guarded production migration step", async () => {
    let commands = 0;
    const result = await prepareHostedWebPrismaClientForBuild(
      {
        MURPH_HOSTED_WEB_PRISMA_GENERATED_BY_MIGRATIONS: "1",
        VERCEL: "1",
        VERCEL_ENV: "production",
        VERCEL_GIT_COMMIT_REF: "main",
      },
      async () => { commands += 1; },
    );

    assert.equal(result, "reused");
    assert.equal(commands, 0);
  });

  test("generates the Prisma client for ordinary and preview builds", async () => {
    const environments: HostedWebProductionMigrationEnvironment[] = [
      {},
      {
        MURPH_HOSTED_WEB_PRISMA_GENERATED_BY_MIGRATIONS: "1",
        VERCEL: "1",
        VERCEL_ENV: "preview",
        VERCEL_GIT_COMMIT_REF: "feature",
      },
    ];

    for (const environment of environments) {
      const calls: Array<{ args: readonly string[]; command: string }> = [];
      const result = await prepareHostedWebPrismaClientForBuild(
        environment,
        async (command, args) => { calls.push({ args, command }); },
      );

      assert.equal(result, "generated");
      assert.deepEqual(calls, [hostedWebProductionPrismaGenerateCommand]);
    }
  });

  test("rejects an invalid production Prisma handoff marker", async () => {
    await assert.rejects(
      () => prepareHostedWebPrismaClientForBuild(
        { MURPH_HOSTED_WEB_PRISMA_GENERATED_BY_MIGRATIONS: "yes" },
        async () => undefined,
      ),
      /MURPH_HOSTED_WEB_PRISMA_GENERATED_BY_MIGRATIONS must be 0 or 1/u,
    );
  });

  test("blocks future destructive Prisma migrations before Vercel deploy promotion", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );

    try {
      await writeMigrationSql(
        migrationsDir,
        hostedWebPrismaPredeployDestructiveMigrationBaseline,
        'ALTER TABLE "hosted_member_routing" DROP COLUMN "legacy_value";',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707170001_add_expand_column",
        'ALTER TABLE "hosted_member_routing" ADD COLUMN "expand_value" TEXT;',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707170002_drop_contract_column",
        'ALTER TABLE "hosted_member_routing" DROP COLUMN "contract_value";',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707170003_rename_contract_column",
        'ALTER TABLE "hosted_member_routing" RENAME COLUMN "expand_value" TO "contract_value";',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707170004_set_not_null",
        'ALTER TABLE "hosted_member_routing" ALTER COLUMN "contract_value" SET NOT NULL;',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707170005_add_required_column",
        'ALTER TABLE "hosted_member_routing" ADD COLUMN "required_value" TEXT NOT NULL;',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707170006_add_validating_check",
        'ALTER TABLE "hosted_mailbox_item" ADD CONSTRAINT "required_value_check" CHECK ("required_value" IS NOT NULL);',
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId, reason }) => ({
          migrationId,
          reason,
        })),
        [
          {
            migrationId: "20260707170002_drop_contract_column",
            reason: "DROP COLUMN",
          },
          {
            migrationId: "20260707170003_rename_contract_column",
            reason: "RENAME COLUMN",
          },
          {
            migrationId: "20260707170004_set_not_null",
            reason: "ALTER COLUMN SET NOT NULL",
          },
          {
            migrationId: "20260707170005_add_required_column",
            reason: "ADD COLUMN NOT NULL",
          },
          {
            migrationId: "20260707170006_add_validating_check",
            reason: "ADD CONSTRAINT CHECK",
          },
        ],
      );
      await assert.rejects(
        () => assertHostedWebPrismaPredeployMigrationsAreExpandOnly(migrationsDir),
        /apps\/web\/prisma\/contract-migrations/u,
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("keeps nullable ADD COLUMN independent from a later trigger function body", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );

    try {
      await writeMigrationSql(
        migrationsDir,
        "20260825000000_nullable_column_then_trigger",
        [
          'ALTER TABLE "hosted_member" ADD COLUMN "note" TEXT;',
          "CREATE FUNCTION preserve_note() RETURNS trigger LANGUAGE plpgsql AS $$",
          "BEGIN",
          '  IF NEW."note" IS NOT NULL THEN',
          "    RETURN NEW;",
          "  END IF;",
          "END;",
          "$$;",
        ].join("\n"),
      );

      assert.deepEqual(
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir),
        [],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test.each([
    [
      "single-quoted values",
      "ALTER TABLE \"hosted_member\" ADD COLUMN \"required_value\" TEXT DEFAULT 'still;one statement' NOT NULL;",
    ],
    [
      "escape-string values",
      "ALTER TABLE \"hosted_member\" ADD COLUMN \"required_value\" TEXT DEFAULT E'escaped\\';still one statement' NOT NULL;",
    ],
    [
      "quoted identifiers",
      'ALTER TABLE "hosted;member" ADD COLUMN "required;value" TEXT NOT NULL;',
    ],
    [
      "line comments",
      'ALTER TABLE "hosted_member" ADD COLUMN "required_value" TEXT -- comment;\nNOT NULL;',
    ],
    [
      "block comments",
      'ALTER TABLE "hosted_member" ADD COLUMN "required_value" TEXT /* comment; */ NOT NULL;',
    ],
    [
      "dollar-quoted values",
      'ALTER TABLE "hosted_member" ADD COLUMN "required_value" TEXT DEFAULT $value$still;one statement$value$ NOT NULL;',
    ],
  ])("preserves semicolons inside %s when classifying one statement", async (
    _context,
    sql,
  ) => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId = "20260825000001_required_column";

    try {
      await writeMigrationSql(migrationsDir, migrationId, sql);

      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))
          .map(({ migrationId: id, reason }) => ({ migrationId: id, reason })),
        [{ migrationId, reason: "ADD COLUMN NOT NULL" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("phone-call notification enum matches schema for fresh and previously applied Telegram-only histories", async () => {
    const enumName = "HostedPhoneCallResultNotificationChannel";
    const schema = await readFile(path.join(appRoot, "prisma/schema.prisma"), "utf8");
    const schemaBody = schema.match(new RegExp(`enum ${enumName}\\s*\\{([^}]+)\\}`, "u"))?.[1];
    assert.ok(schemaBody);
    const expected = schemaBody.trim().split(/\s+/u).sort();
    const migrationsDir = path.join(appRoot, "prisma/migrations");
    const fresh = new Set<string>();
    const previouslyApplied = new Set(["telegram"]);
    let created = false;
    let forwardAdds = 0;
    for (const entry of (await readdir(migrationsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const sql = await readFile(path.join(migrationsDir, entry.name, "migration.sql"), "utf8");
      const create = sql.match(new RegExp(`CREATE TYPE "${enumName}"\\s+AS ENUM \\(([^)]+)\\)`, "u"));
      if (create) {
        created = true;
        for (const value of create[1].matchAll(/'([^']+)'/gu)) fresh.add(value[1]);
      }
      for (const add of sql.matchAll(new RegExp(`ALTER TYPE "${enumName}" ADD VALUE IF NOT EXISTS '([^']+)'`, "gu"))) {
        assert.ok(created, "enum extension must follow its creation migration");
        fresh.add(add[1]);
        previouslyApplied.add(add[1]);
        forwardAdds += 1;
      }
    }
    assert.ok(created);
    assert.ok(forwardAdds > 0, "an applied Telegram-only history needs a forward migration");
    assert.deepEqual([...fresh].sort(), expected);
    assert.deepEqual([...previouslyApplied].sort(), expected);
  });

  test("admits only the reviewed post-rotation domain-root constraint migration", async () => {
    const migrationId = "20261204000000_hosted_domain_root_authority_ml_dsa_65_only";
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-authority-cutover-"));
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      for (const changed of [sql.replace("NOT VALID", ""), sql.replace("'decrypt_only'", "'retired'"), sql.replaceAll("'5s'", "'0'")]) {
        await writeMigrationSql(migrationsDir, migrationId, changed);
        assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))[0]?.reason, "ADD CONSTRAINT CHECK");
      }
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("keeps existing hosted web Prisma migration history exempt", async () => {
    await assert.doesNotReject(() =>
      assertHostedWebPrismaPredeployMigrationsAreExpandOnly(
        path.join(appRoot, "prisma", "migrations"),
      ),
    );
  });

  test.each([
    ["20261127130000_health_profile", "DEFAULT 'none'", "DEFAULT 'photo'"],
    ["20261129120000_health_working_on_positions", "position >= 0", "position > 0"],
  ])("permits only the compatible profile expansion in %s", async (migrationId, original, changed) => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-profile-migration-"));
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      for (const incompatible of [sql.replace(original, changed), sql.replace(") NOT VALID;", ");")]) {
        await writeMigrationSql(migrationsDir, migrationId, incompatible);
        assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))[0]?.reason, "ADD CONSTRAINT CHECK");
      }
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("permits only the mixed-writer clinical return expansion", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261124120000_clinical_native_return";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      for (const changed of [
        sql.replace("('ios', 'ios-dev')", "('ios')"),
        sql + '\nALTER TABLE "clinical_record_oauth_session" ADD CONSTRAINT "extra" CHECK ("app_return" IS NULL);',
      ]) {
        await writeMigrationSql(migrationsDir, migrationId, changed);
        assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))[0]?.reason, "ADD CONSTRAINT CHECK");
      }
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits Linq recovery compatibility to its additive defaulted fields", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261008210000_linq_bounded_terminal_recovery";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, migrationId, `${sql}\nDROP TABLE "hosted_member";`);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))
          .map(({ migrationId: id, reason }) => ({ migrationId: id, reason })),
        [{ migrationId, reason: "DROP TABLE" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the game graph expansion to constraint replacement", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261021180000_game_heart_rate_entry";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, migrationId, `${sql}\nDROP TABLE "game_entry";`);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))
          .map(({ migrationId: id, reason }) => ({ migrationId: id, reason })),
        [{ migrationId, reason: "DROP TABLE" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the cold-ingest media expansion to constraint replacement", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261102120000_hosted_cold_ingest_media";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, migrationId, `${sql}\nALTER TABLE hosted_runtime_media DROP COLUMN expires_at;`);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))
          .map(({ migrationId: id, reason }) => ({ migrationId: id, reason })),
        [{ migrationId, reason: "DROP COLUMN" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the group departure reason expansion to constraint replacement", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261112080000_linq_group_leave_assistant_reason";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, migrationId, `${sql}\nALTER TABLE hosted_linq_group_leave DROP COLUMN left_at;`);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))
          .map(({ migrationId: id, reason }) => ({ migrationId: id, reason })),
        [{ migrationId, reason: "DROP COLUMN" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test.each([
    "20261119213000_game_place_art_story",
    "20261126060000_game_area_art_claims",
    "20261129230000_health_activity_kind_ride_hike",
    "20261205120000_place_art_private_images",
  ])("accepts the widened check in %s and rejects an unrelated column drop", async migrationId => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, migrationId, `${sql}\nALTER TABLE game_place_art DROP COLUMN bytes;`);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))
          .map(({ migrationId: id, reason }) => ({ migrationId: id, reason })),
        [{ migrationId, reason: "DROP COLUMN" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits many-game compatibility to the two obsolete roster guards", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "game-many-migration-"));
    const migrationId = "20261101230000_game_many_per_pair";
    try {
      const directory = path.join(root, migrationId);
      await mkdir(directory);
      const sql = await readFile(path.join(appRoot, "prisma/migrations", migrationId, "migration.sql"), "utf8");
      await writeFile(path.join(directory, "migration.sql"), sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(root), []);
      await writeFile(path.join(directory, "migration.sql"), sql + '\nALTER TABLE "game" DROP COLUMN "terms";');
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(root)).length, 1);
      await writeFile(path.join(directory, "migration.sql"), sql + '\nDROP INDEX "unrelated_index";');
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(root)).length, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("limits share-attempt compatibility to the reviewed primary key move", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261119200000_game_progress_share_attempts";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      for (const extra of ['ALTER TABLE "game_progress_award" DROP CONSTRAINT "game_progress_award_pkey";',
        'ALTER TABLE "game_progress_share" DROP CONSTRAINT "game_progress_share_award_fkey";']) {
        await writeMigrationSql(migrationsDir, migrationId, `${sql}\n${extra}`);
        assert.deepEqual((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).map(({ reason }) => reason), ["DROP CONSTRAINT"]);
      }
      await writeMigrationSql(migrationsDir, migrationId, sql);
      await writeMigrationSql(migrationsDir, "20261119200001_unreviewed_share_change", sql);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).map(({ migrationId }) => migrationId),
        ["20261119200001_unreviewed_share_change"],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits negotiation compatibility to the exact reviewed game constraint expansion", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261022071000_game_negotiation";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      for (const [extra, reason] of [
        ['ALTER TABLE "game" ADD CONSTRAINT "unreviewed_check" CHECK ("length_days" > 7);', "ADD CONSTRAINT CHECK"],
        ['ALTER TABLE "game" DROP CONSTRAINT "game_length_days_check";', "DROP CONSTRAINT"],
        ['DROP TABLE "game_entry";', "DROP TABLE"],
      ]) {
        await writeMigrationSql(migrationsDir, migrationId, `${sql}\n${extra}`);
        assert.deepEqual(
          (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).map(({ reason }) => reason),
          [reason],
        );
      }
      // Reusing a reviewed constraint name cannot authorize a tighter check.
      await writeMigrationSql(migrationsDir, migrationId, sql.replace("'invited', 'negotiating',", "'negotiating',"));
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))[0]?.reason, "ADD CONSTRAINT CHECK");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      await writeMigrationSql(migrationsDir, "20261022071001_unreviewed_game_change", sql);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).map(({ migrationId }) => migrationId),
        ["20261022071001_unreviewed_game_change"],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits v1 compatibility to the exact reviewed game constraint expansion", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "hosted-web-prisma-migrations-"));
    const migrationId = "20261022220000_game_v1";
    try {
      const sql = await readFile(path.join(appRoot, "prisma", "migrations", migrationId, "migration.sql"), "utf8");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      for (const [extra, reason] of [
        ['ALTER TABLE "game" ADD CONSTRAINT "unreviewed_check" CHECK ("length_days" > 7);', "ADD CONSTRAINT CHECK"],
        ['ALTER TABLE "game" DROP CONSTRAINT "game_status_check";', "DROP CONSTRAINT"],
        ['DROP TABLE "game_entry";', "DROP TABLE"],
      ]) {
        await writeMigrationSql(migrationsDir, migrationId, `${sql}\n${extra}`);
        assert.deepEqual(
          (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).map(({ reason }) => reason),
          [reason],
        );
      }
      // Reusing a reviewed constraint name cannot authorize a tighter check.
      await writeMigrationSql(migrationsDir, migrationId, sql.replace("BETWEEN 1 AND 365", "BETWEEN 3 AND 365"));
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir))[0]?.reason, "ADD CONSTRAINT CHECK");
      await writeMigrationSql(migrationsDir, migrationId, sql);
      await writeMigrationSql(migrationsDir, "20261022220001_unreviewed_game_change", sql);
      assert.deepEqual(
        (await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).map(({ migrationId }) => migrationId),
        ["20261022220001_unreviewed_game_change"],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the detached direct-proof predeploy exception to its proved DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId =
      "20260727040000_relax_hosted_usage_credit_detached_direct_proof";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_usage_credit_purchase"',
          '  DROP CONSTRAINT "hosted_usage_credit_purchase_active_payer_required",',
          '  ADD CONSTRAINT "hosted_usage_credit_purchase_active_payer_required"',
          '    CHECK ("payer_member_id" IS NOT NULL);',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the detached automatic-refill failure exception to constraint replacement", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId =
      "20260810050000_relax_detached_automatic_refill_failure";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_usage_credit_purchase"',
          '  DROP CONSTRAINT "hosted_usage_credit_purchase_active_payer_required",',
          '  ADD CONSTRAINT "hosted_usage_credit_purchase_active_payer_required"',
          '    CHECK ("payer_member_id" IS NOT NULL);',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{ migrationId, reason: "DROP TABLE" }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the referral ledger constraint predeploy exception to its proved DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId =
      "20260728030000_hosted_usage_referral_credit_entry_constraints";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_usage_credit_entry"',
          '  DROP CONSTRAINT "hosted_usage_credit_entry_amount_direction_valid",',
          '  ADD CONSTRAINT "hosted_usage_credit_entry_amount_direction_valid"',
          '    CHECK ("amount_usd_micros" <> 0) NOT VALID;',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the composable referral index relaxation to its proved DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId =
      "20260729190000_composable_usage_referral_missions";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'DROP INDEX "hosted_usage_referral_target_container_key";',
          'DROP INDEX "hosted_usage_referral_one_armed_per_referrer";',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits capped sponsorship predeploy compatibility to its proved DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId = "20260730120000_hosted_capped_group_sponsorship";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_usage_credit_purchase"',
          '  ADD CONSTRAINT "sponsorship_shape"',
          '    CHECK ("group_sponsorship_authorization_id" IS NULL) NOT VALID;',
          'DROP INDEX "hosted_usage_credit_purchase_active_payer_key";',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the Starter ledger constraint predeploy exception to its proved DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId = "20260807204000_non_expiring_starter_usage";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_usage_credit_entry"',
          '  DROP CONSTRAINT "hosted_usage_credit_entry_amount_direction_valid",',
          '  ADD CONSTRAINT "hosted_usage_credit_entry_amount_direction_valid"',
          '    CHECK ("kind" IN (\'starter_grant\', \'purchase_grant\')) NOT VALID;',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits grant projection predeploy compatibility to its proved NOT NULL DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId =
      "20260810150000_hosted_usage_credit_grant_slot_release";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_usage_credit_grant"',
          '  ALTER COLUMN "beneficiary_member_id" SET NOT NULL,',
          '  ALTER COLUMN "beneficiary_sequence" SET NOT NULL;',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("limits the complete Family Max plan-code contract to its proved DDL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    const migrationId = "20260809160000_add_hosted_family_max_plan_code";

    try {
      await writeMigrationSql(
        migrationsDir,
        migrationId,
        [
          'ALTER TABLE "hosted_account_group_membership"',
          '  ALTER COLUMN "plan_code" SET NOT NULL,',
          '  DROP CONSTRAINT "hosted_account_group_membership_plan_code_check",',
          '  ADD CONSTRAINT "hosted_account_group_membership_plan_code_check"',
          '    CHECK ("plan_code" IN (\'pulse\', \'edge\', \'max\')) NOT VALID;',
          'DROP TABLE "hosted_member";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId: id, reason }) => ({
          migrationId: id,
          reason,
        })),
        [{
          migrationId,
          reason: "DROP TABLE",
        }],
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("keeps known post-baseline destructive migration history exempt", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );

    try {
      await writeMigrationSql(
        migrationsDir,
        hostedWebPrismaPredeployDestructiveMigrationBaseline,
        'ALTER TABLE "hosted_member_routing" DROP COLUMN "legacy_value";',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707180000_hosted_vault_share_projection_scopes",
        [
          'ALTER TABLE "hosted_vault_share"',
          '  ALTER COLUMN "projection_scope_key" SET NOT NULL;',
          'DROP INDEX IF EXISTS "hosted_vault_share_active_grantor_projection_idx";',
        ].join("\n"),
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(destructiveMigrations, []);
      await assert.doesNotReject(() =>
        assertHostedWebPrismaPredeployMigrationsAreExpandOnly(migrationsDir),
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("permits only the exact owner-approved direct game storage cutover", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "game-storage-cutover-"));
    const migrationId = "20261102230000_game_seat_storage";
    const sql = await readFile(new URL(`../prisma/migrations/${migrationId}/migration.sql`, import.meta.url), "utf8");
    try {
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, migrationId, `${sql}\nDROP TABLE game_profile;`);
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).length, 1);
      await writeMigrationSql(migrationsDir, "20261102230001_unreviewed_game_cutover", sql);
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).length, 2);
    } finally {
      await rm(migrationsDir, { recursive: true, force: true });
    }
  });

  test("permits the additive reminder migration and nothing else by that allowance", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "game-reminders-migration-"));
    const migrationId = "20261106220000_game_reminders";
    const sql = await readFile(new URL(`../prisma/migrations/${migrationId}/migration.sql`, import.meta.url), "utf8");
    try {
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, "20261106220001_unreviewed_reminders", sql);
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).length, 1);
    } finally {
      await rm(migrationsDir, { recursive: true, force: true });
    }
  });

  test("permits the additive every-evening reminder preference", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "game-reminder-cadence-migration-"));
    const migrationId = "20261107010000_game_reminder_every_day";
    const sql = await readFile(new URL(`../prisma/migrations/${migrationId}/migration.sql`, import.meta.url), "utf8");
    try {
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
      await writeMigrationSql(migrationsDir, "20261107010001_unreviewed_cadence", sql);
      assert.equal((await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir)).length, 1);
    } finally {
      await rm(migrationsDir, { recursive: true, force: true });
    }
  });

  test("permits the additive Not for me list", async () => {
    const migrationsDir = await mkdtemp(path.join(tmpdir(), "game-not-for-me-migration-"));
    const migrationId = "20261116210000_game_profile_not_for_me";
    const sql = await readFile(new URL(`../prisma/migrations/${migrationId}/migration.sql`, import.meta.url), "utf8");
    try {
      await writeMigrationSql(migrationsDir, migrationId, sql);
      assert.deepEqual(await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir), []);
    } finally {
      await rm(migrationsDir, { recursive: true, force: true });
    }
  });

  test("blocks newly introduced backdated destructive Prisma migrations", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    let commandRan = false;

    try {
      await writeMigrationSql(
        migrationsDir,
        hostedWebPrismaPredeployDestructiveMigrationBaseline,
        'ALTER TABLE "hosted_member_routing" DROP COLUMN "legacy_value";',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707165959_drop_contract_column",
        'ALTER TABLE "hosted_member_routing" DROP COLUMN "contract_value";',
      );

      const destructiveMigrations =
        await findHostedWebPrismaPredeployDestructiveMigrations(migrationsDir);

      assert.deepEqual(
        destructiveMigrations.map(({ migrationId, reason }) => ({
          migrationId,
          reason,
        })),
        [
          {
            migrationId: "20260707165959_drop_contract_column",
            reason: "DROP COLUMN",
          },
        ],
      );
      await assert.rejects(
        () =>
          runHostedWebPrismaMigrateDeploy(
            {
              DIRECT_DATABASE_URL: "postgresql://direct.example.com:5432/app",
            },
            async () => {
              commandRan = true;
            },
            { prismaMigrationsDir: migrationsDir },
          ),
        /Destructive or incompatible hosted web Prisma migration/u,
      );
      assert.equal(commandRan, false);
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("stops Prisma deploy before the database when a future destructive migration is present", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-prisma-migrations-"),
    );
    let commandRan = false;

    try {
      await writeMigrationSql(
        migrationsDir,
        "20260707180000_drop_contract_table",
        'DROP TABLE "hosted_obsolete_state";',
      );

      await assert.rejects(
        () =>
          runHostedWebPrismaMigrateDeploy(
            {
              DIRECT_DATABASE_URL: "postgresql://direct.example.com:5432/app",
            },
            async () => {
              commandRan = true;
            },
            { prismaMigrationsDir: migrationsDir },
          ),
        /Destructive or incompatible hosted web Prisma migration/u,
      );
      assert.equal(commandRan, false);
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("propagates migration failures so the production build stops", async () => {
    await assert.rejects(
      () =>
        runHostedWebProductionMigrationsIfNeeded(
          {
            HOSTED_APP_SESSION_HMAC_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
            HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://join.example.test",
            VERCEL: "1",
            VERCEL_ENV: "production",
            VERCEL_GIT_COMMIT_REF: "main",
          },
          async () => {
            throw new Error("migration failed");
          },
        ),
      /migration failed/u,
    );
  });

  test("uses DIRECT_DATABASE_URL for Prisma migrations when it is configured", () => {
    assert.deepEqual(
      resolveHostedWebMigrationDatabaseUrl({
        DATABASE_URL: "postgresql://runtime.example.com:5432/app",
        DIRECT_DATABASE_URL: "postgresql://direct.example.com:5432/app",
      }),
      {
        source: "DIRECT_DATABASE_URL",
        url: "postgresql://direct.example.com:5432/app",
      },
    );
  });

  test("normalizes Prisma system SSL file markers for raw migration clients", () => {
    assert.equal(
      normalizeHostedWebMigrationDatabaseUrl(
        "postgresql://direct.example.com:5432/app?sslmode=require&sslrootcert=system&sslcert=system&sslkey=system",
      ),
      "postgresql://direct.example.com:5432/app?sslmode=require",
    );
    assert.equal(
      normalizeHostedWebMigrationDatabaseUrl(
        "postgresql://direct.example.com:5432/app?sslrootcert=/etc/ssl/root.pem",
      ),
      "postgresql://direct.example.com:5432/app?sslrootcert=/etc/ssl/root.pem",
    );
  });

  test("uses normalized DIRECT_DATABASE_URL for migration clients", () => {
    assert.deepEqual(
      resolveHostedWebMigrationDatabaseUrl({
        DIRECT_DATABASE_URL:
          "postgresql://direct.example.com:5432/app?sslmode=require&sslrootcert=system",
      }),
      {
        source: "DIRECT_DATABASE_URL",
        url: "postgresql://direct.example.com:5432/app?sslmode=require",
      },
    );
  });

  test("pins every production migration connection to the canonical schema owner", () => {
    const ownerUrl = withHostedWebMigrationOwner(
      "postgresql://direct.example.com:5432/app?sslmode=require&options=-c%20statement_timeout%3D5000",
    );
    const parsed = new URL(ownerUrl);

    assert.equal(
      parsed.searchParams.get("options"),
      `-c statement_timeout=5000 -c role=${hostedWebMigrationOwnerRole}`,
    );
    assert.equal(
      parsed.search,
      "?sslmode=require&options=-c%20statement_timeout%3D5000%20-c%20role%3Dpostgres",
    );
  });

  test("fails closed on ownership drift while allowing canonical bootstrap", async () => {
    const database = (
      isCanonicalOwner: boolean,
      ledgerExists: boolean,
      ownsLedger: boolean,
    ) => ({
      async query() {
        return {
          rows: [
            {
              is_canonical_owner: isCanonicalOwner,
              owns_prisma_migration_ledger: ownsLedger,
              prisma_migration_ledger_exists: ledgerExists,
            },
          ],
        };
      },
    });

    await assert.rejects(
      () => assertHostedWebMigrationOwner(database(false, true, true)),
      /did not assume the canonical schema owner/u,
    );
    await assert.rejects(
      () => assertHostedWebMigrationOwner(database(true, true, false)),
      /does not own the Prisma migration ledger/u,
    );
    await assertHostedWebMigrationOwner(database(true, false, false));
  });

  test("requires DIRECT_DATABASE_URL for Vercel production migrations", () => {
    assert.throws(
      () =>
        resolveHostedWebMigrationDatabaseUrl({
          VERCEL: "1",
          VERCEL_ENV: "production",
          DATABASE_URL: "postgresql://runtime.example.com:5432/app",
        }),
      /DIRECT_DATABASE_URL is required/u,
    );
  });

  test("rejects known pooled Postgres endpoints for Prisma migrations", () => {
    assert.throws(
      () =>
        resolveHostedWebMigrationDatabaseUrl({
          DIRECT_DATABASE_URL: "postgresql://pool.example.com:6432/app",
        }),
      /known pooled Postgres port 6432/u,
    );
  });

  test("rejects the other known pooled Postgres endpoint for Prisma migrations", () => {
    assert.throws(
      () =>
        resolveHostedWebMigrationDatabaseUrl({
          DIRECT_DATABASE_URL: "postgresql://pool.example.com:6543/app",
        }),
      /known pooled Postgres port 6543/u,
    );
  });

  test("verifies the canonical owner before passing the direct URL to Prisma", async () => {
    const calls: Array<{
      args: readonly string[];
      command: string;
      databaseUrl: string | undefined;
      directDatabaseUrl: string | undefined;
    }> = [];
    const events: string[] = [];
    const verifiedUrls: string[] = [];

    await runHostedWebPrismaMigrateDeploy(
      {
        DATABASE_URL: "postgresql://runtime.example.com:5432/app",
        DIRECT_DATABASE_URL:
          "postgresql://direct.example.com:5432/app?sslmode=require&sslrootcert=system",
      },
      async (command, args, environment) => {
        events.push("run");
        calls.push({
          args,
          command,
          databaseUrl: environment.DATABASE_URL,
          directDatabaseUrl: environment.DIRECT_DATABASE_URL,
        });
      },
      {
        async verifyMigrationOwner(databaseUrl) {
          events.push("verify:start");
          await Promise.resolve();
          events.push("verify:complete");
          verifiedUrls.push(databaseUrl);
        },
        async verifySchemaContract(databaseUrl) {
          events.push("schema");
          verifiedUrls.push(databaseUrl);
        },
      },
    );

    const expectedOwnerUrl =
      "postgresql://direct.example.com:5432/app?sslmode=require&options=-c%20role%3Dpostgres";
    assert.deepEqual(events, ["verify:start", "verify:complete", "run", "schema"]);
    assert.deepEqual(verifiedUrls, [expectedOwnerUrl, expectedOwnerUrl]);
    assert.deepEqual(calls, [
      {
        command: hostedWebPrismaMigrateDeployCommand.command,
        args: hostedWebPrismaMigrateDeployCommand.args,
        databaseUrl: expectedOwnerUrl,
        directDatabaseUrl: expectedOwnerUrl,
      },
    ]);
  });

  test("requires explicit opt-in for hosted web contract migrations", async () => {
    assert.equal(shouldRunHostedWebProductionContractMigrations({}), false);
    assert.equal(
      shouldRunHostedWebProductionContractMigrations({
        MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS: "1",
      }),
      true,
    );
    assert.equal(
      await runHostedWebProductionContractMigrationsIfNeeded(
        {},
        { migrationsDir: path.join(appRoot, "missing-contract-migrations") },
      ),
      "skipped",
    );
  });

  test("lists hosted web contract migrations in id order with stable checksums", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-contract-migrations-"),
    );

    try {
      await writeMigrationSql(
        migrationsDir,
        "20260707180002_second",
        'ALTER TABLE "hosted_member_routing" DROP COLUMN IF EXISTS "second";',
      );
      await writeMigrationSql(
        migrationsDir,
        "20260707180001_first",
        'ALTER TABLE "hosted_member_routing" DROP COLUMN IF EXISTS "first";',
      );

      const migrations = await listHostedWebContractMigrations(migrationsDir);

      assert.deepEqual(
        migrations.map(({ id }) => id),
        ["20260707180001_first", "20260707180002_second"],
      );
      assert.ok(migrations[0]!.checksum.length > 0);
      assert.notEqual(migrations[0]!.checksum, migrations[1]!.checksum);
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("omits contract migrations superseded by predeploy proof constraints", async () => {
    const migrations = await listHostedWebContractMigrations();

    for (const migrationId of [
      "20260714150000_require_hosted_family_plan_codes",
      "20260720233000_hosted_group_usage_funding_invariants",
      "20260726123000_allow_hosted_usage_referral_credit_entries",
    ]) {
      assert.equal(
        migrations.some(({ id }) => id === migrationId),
        false,
      );
    }
    assert.equal(
      migrations.some(
        ({ id }) =>
          id === "20260728031000_resynchronize_hosted_usage_credit_purchase_grants",
      ),
      true,
    );
    assert.equal(
      migrations.some(
        ({ id }) =>
          id === "20260729183000_rebuild_linq_delivery_health_after_drain",
      ),
      true,
    );
  });

  test("checks the canonical owner before contract migration SQL", async () => {
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), "hosted-web-contract-owner-"),
    );
    const database = new FakeContractMigrationDatabase();
    let connectionString: string | undefined;

    try {
      await writeMigrationSql(
        migrationsDir,
        "20260707180000_owner_guard",
        'ALTER TABLE "hosted_member_routing" DROP COLUMN IF EXISTS "legacy";',
      );

      assert.equal(
        await runHostedWebProductionContractMigrationsIfNeeded(
          {
            DIRECT_DATABASE_URL: "postgresql://direct.example.com:5432/app",
            MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS: "1",
          },
          {
            clientFactory(ownerUrl) {
              connectionString = ownerUrl;
              return database;
            },
            migrationsDir,
          },
        ),
        "ran",
      );

      assert.equal(database.connected, true);
      assert.equal(database.ended, true);
      assert.equal(
        new URL(connectionString ?? "").searchParams.get("options"),
        `-c role=${hostedWebMigrationOwnerRole}`,
      );
      assert.ok(
        database.queries.findIndex((query) => query.includes("is_canonical_owner"))
          < database.queries.indexOf("BEGIN"),
        "contract migrations must verify canonical ownership before opening a DDL transaction",
      );
    } finally {
      await rm(migrationsDir, { force: true, recursive: true });
    }
  });

  test("keeps warm-old group join bridges until the post-drain contract lane", async () => {
    const sql = await readFile(
      path.join(
        appRoot,
        "prisma",
        "contract-migrations",
        "20260711230000_drop_group_join_compatibility_bridges",
        "migration.sql",
      ),
      "utf8",
    );

    assert.match(
      sql,
      /DROP TRIGGER IF EXISTS "hosted_group_join_confirmation_eligibility_bridge"/u,
    );
    assert.match(
      sql,
      /DROP TRIGGER IF EXISTS "hosted_linq_home_participant_clear_bridge"/u,
    );
    assert.match(sql, /DROP FUNCTION IF EXISTS set_hosted_group_join_confirmation_eligibility\(\)/u);
    assert.match(sql, /DROP FUNCTION IF EXISTS clear_orphaned_hosted_linq_home_participant\(\)/u);
  });

  test("repeats the Linq invite orphan scrub in the post-drain contract lane", async () => {
    const migrationId =
      "20260715150000_delete_orphaned_linq_invite_deliveries_after_drain";
    const migrations = await listHostedWebContractMigrations();
    const migration = migrations.find(({ id }) => id === migrationId);
    const predeploySql = await readFile(
      path.join(
        appRoot,
        "prisma",
        "migrations",
        "20260715120000_delete_orphaned_linq_invite_deliveries",
        "migration.sql",
      ),
      "utf8",
    );

    assert.ok(migration, `Expected contract migration ${migrationId}`);
    assert.equal(migration.sql, predeploySql);
  });

  test("pins the wearable outreach preference Web rollback floor in operator docs", async () => {
    const readme = await readFile(path.join(appRoot, "README.md"), "utf8");

    assert.match(
      readme,
      /Apply the additive preference-table migration, deploy the preference-aware Web,[\s\S]*only then deploy the Worker\/runtime operation/u,
    );
    assert.match(
      readme,
      /Once the operation can produce its first durable row, the preference-aware Web\s+is the hard rollback floor/u,
    );
    assert.match(
      readme,
      /A\s+preference-unaware Web is not a valid rollback target while preference rows may\s+exist/u,
    );
    assert.match(readme, /Recovery is a forward\s+deploy of a compatible Web/u);
  });

  test("pins the Linq invite deletion producer rollback floor in operator docs", async () => {
    const readme = await readFile(path.join(appRoot, "README.md"), "utf8");

    assert.match(
      readme,
      /Linq invite-delivery data-producer rollback floor is\s+`e67aedb61fd021f50cadae147b92006fef43b97e`/u,
    );
    assert.match(readme, /do not\s+roll Vercel below this floor/iu);
    assert.match(
      readme,
      /Rerunning the existing workflow is not a repair[\s\S]*recorded migration ID[\s\S]*make its SQL skip/u,
    );
    assert.match(
      readme,
      /new\s+timestamped cleanup migration or explicit operator SQL/u,
    );
  });

  test("applies hosted web contract migrations idempotently and rejects checksum drift", async () => {
    const database = new FakeContractMigrationDatabase();
    const migration: HostedWebContractMigration = {
      checksum: "checksum-1",
      id: "20260707180000_drop_legacy_column",
      sql: 'ALTER TABLE "hosted_member_routing" DROP COLUMN IF EXISTS "legacy";',
      sqlPath: "migration.sql",
    };

    assert.deepEqual(
      await applyHostedWebContractMigrations(database, [migration]),
      { applied: 1, skipped: 0 },
    );
    assert.ok(
      database.queries.indexOf("SET LOCAL lock_timeout = '5s'")
        < database.queries.indexOf(migration.sql),
      "contract migrations must set a short lock timeout before DDL",
    );
    assert.ok(
      database.queries.indexOf("SET LOCAL statement_timeout = '30s'")
        < database.queries.indexOf(migration.sql),
      "contract migrations must bound statement runtime before DDL",
    );
    assert.deepEqual(
      await applyHostedWebContractMigrations(database, [migration]),
      { applied: 0, skipped: 1 },
    );
    await assert.rejects(
      () =>
        applyHostedWebContractMigrations(database, [
          {
            ...migration,
            checksum: "checksum-2",
          },
        ]),
      /different checksum/u,
    );
  });

  test("fails closed instead of waiting on hosted web contract migration lock contention", async () => {
    const database = new FakeContractMigrationDatabase({
      advisoryLockAcquired: false,
    });
    const migration: HostedWebContractMigration = {
      checksum: "checksum-1",
      id: "20260707180000_drop_legacy_column",
      sql: 'ALTER TABLE "hosted_member_routing" DROP COLUMN IF EXISTS "legacy";',
      sqlPath: "migration.sql",
    };

    await assert.rejects(
      () => applyHostedWebContractMigrations(database, [migration]),
      /lock is already held/u,
    );
    assert.ok(
      database.queries.some((query) => query.includes("pg_try_advisory_xact_lock")),
    );
    assert.ok(
      !database.queries.some((query) =>
        /\bpg_advisory_xact_lock\s*\(/u.test(query),
      ),
      "contract migrations must not wait on the advisory lock",
    );
    assert.ok(!database.queries.includes(migration.sql));
    assert.ok(database.queries.includes("ROLLBACK"));
  });

  test("resolves current Vercel production alias SHA from provider-shaped JSON", async () => {
    const environment = {
      HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
      HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
      HOSTED_WEB_VERCEL_TEAM_ID: "team-id",
      HOSTED_WEB_VERCEL_TOKEN: "token",
    };
    const aliasUrl =
      "https://api.vercel.com/v4/aliases/www.withmurph.ai?projectId=project-id&teamId=team-id";
    const cases = [
      {
        aliasResponse: { deploymentId: "dpl_direct" },
        deploymentUrl:
          "https://api.vercel.com/v13/deployments/dpl_direct?withGitRepoInfo=true&teamId=team-id",
      },
      {
        aliasResponse: { deployment: { id: "dpl_nested" } },
        deploymentUrl:
          "https://api.vercel.com/v13/deployments/dpl_nested?withGitRepoInfo=true&teamId=team-id",
      },
      {
        aliasResponse: { deployment: { url: "murph-abc.vercel.app" } },
        deploymentUrl:
          "https://api.vercel.com/v13/deployments/murph-abc.vercel.app?withGitRepoInfo=true&teamId=team-id",
      },
    ];

    for (const testCase of cases) {
      const requests: Array<{
        authorization: string | undefined;
        url: string;
      }> = [];
      const resolvedSha = await resolveVercelProductionAliasSha(
        environment,
        async (url, init) => {
          requests.push({
            authorization:
              init?.headers === undefined
                ? undefined
                : new Headers(init.headers).get("authorization") ?? undefined,
            url,
          });

          if (url.includes("/v4/aliases/")) {
            return jsonFetchResponse(testCase.aliasResponse);
          }

          if (url.includes("/v13/deployments/")) {
            return jsonFetchResponse({
              gitSource: { sha: "sha-from-git-source" },
              meta: { githubCommitSha: "spoofed-meta-sha" },
            });
          }

          throw new Error(`Unexpected Vercel URL: ${url}`);
        },
      );

      assert.equal(resolvedSha, "sha-from-git-source");
      assert.deepEqual(requests, [
        {
          authorization: "Bearer token",
          url: aliasUrl,
        },
        {
          authorization: "Bearer token",
          url: testCase.deploymentUrl,
        },
      ]);
    }

    await assert.rejects(
      () =>
        resolveVercelProductionAliasSha(environment, async (url) => {
          if (url.includes("/v4/aliases/")) {
            return jsonFetchResponse({ deploymentId: "dpl_123" });
          }

          return jsonFetchResponse({
            meta: { githubCommitSha: "spoofed-meta-sha" },
          });
        }),
      /gitSource\.sha/u,
    );
  });

  test("verifies every paginated Vercel production custom domain against one exact deployment", async () => {
    const expectedGitSha = "a".repeat(40);
    const environment = {
      HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
      HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
      HOSTED_WEB_VERCEL_TEAM_ID: "team-id",
      HOSTED_WEB_VERCEL_TOKEN: "token",
    };
    const requests: Array<{
      authorization: string | undefined;
      url: string;
    }> = [];

    const result = await verifyVercelProductionDeployment(
      environment,
      {
        deploymentUrl: "https://murph-exact.vercel.app",
        expectedGitSha,
      },
      async (url, init) => {
        requests.push({
          authorization:
            init?.headers === undefined
              ? undefined
              : new Headers(init.headers).get("authorization") ?? undefined,
          url,
        });
        if (url.includes("/v13/deployments/murph-alias.vercel.app")) {
          return jsonFetchResponse({ id: "dpl_exact" });
        }
        if (url.includes("/v13/deployments/")) {
          return jsonFetchResponse({
            gitSource: { sha: expectedGitSha },
            id: "dpl_exact",
            projectId: "project-id",
            readyState: "READY",
            target: "production",
          });
        }
        if (url.includes("/domains") && url.includes("until=123")) {
          return jsonFetchResponse({
            domains: [
              {
                customEnvironmentId: null,
                gitBranch: null,
                name: "callbacks.withmurph.ai",
              },
              {
                customEnvironmentId: "env_preview",
                gitBranch: null,
                name: "custom-preview.withmurph.ai",
              },
            ],
            pagination: { next: null },
          });
        }
        if (url.includes("/domains")) {
          return jsonFetchResponse({
            domains: [
              {
                customEnvironmentId: null,
                gitBranch: null,
                name: "www.withmurph.ai",
              },
              {
                customEnvironmentId: null,
                gitBranch: null,
                name: "app.withmurph.ai",
              },
              {
                customEnvironmentId: null,
                gitBranch: "feature",
                name: "branch.withmurph.ai",
              },
            ],
            pagination: { next: 123 },
          });
        }
        if (url.includes("/v4/aliases/")) {
          if (url.includes("app.withmurph.ai")) {
            return jsonFetchResponse({ deploymentId: "dpl_exact" });
          }
          if (url.includes("callbacks.withmurph.ai")) {
            return jsonFetchResponse({ deployment: { id: "dpl_exact" } });
          }
          return jsonFetchResponse({
            deployment: { url: "murph-alias.vercel.app" },
          });
        }
        throw new Error(`Unexpected Vercel URL: ${url}`);
      },
    );

    assert.deepEqual(result, {
      deploymentId: "dpl_exact",
      gitSha: expectedGitSha,
      productionDomainCount: 3,
    });
    assert.ok(requests.every((request) => request.authorization === "Bearer token"));
    assert.equal(
      requests.filter((request) => request.url.includes("/v4/aliases/")).length,
      3,
    );
    assert.equal(
      requests.filter((request) =>
        request.url.includes("/v13/deployments/murph-alias.vercel.app"),
      ).length,
      1,
    );
    assert.ok(requests.some((request) => request.url.includes("limit=100&until=123")));
  });

  test("verifies the deployment currently owned by the production alias", async () => {
    const expectedGitSha = "c".repeat(40);
    const environment = {
      HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
      HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
      HOSTED_WEB_VERCEL_TOKEN: "token",
    };
    const requests: string[] = [];

    const result = await verifyCurrentVercelProductionDeployment(
      environment,
      expectedGitSha,
      async (url) => {
        requests.push(url);
        if (url.includes("/v13/deployments/dpl_current")) {
          return jsonFetchResponse({
            gitSource: { sha: expectedGitSha },
            id: "dpl_current",
            projectId: "project-id",
            readyState: "READY",
            target: "production",
          });
        }
        if (url.includes("/domains")) {
          return jsonFetchResponse({
            domains: [
              {
                customEnvironmentId: null,
                gitBranch: null,
                name: "www.withmurph.ai",
              },
            ],
            pagination: { next: null },
          });
        }
        if (url.includes("/v4/aliases/")) {
          return jsonFetchResponse({ deploymentId: "dpl_current" });
        }
        throw new Error(`Unexpected Vercel URL: ${url}`);
      },
    );

    assert.deepEqual(result, {
      deploymentId: "dpl_current",
      gitSha: expectedGitSha,
      productionDomainCount: 1,
    });
    assert.equal(
      requests.filter((url) => url.includes("/v13/deployments/dpl_current")).length,
      1,
    );
    assert.ok(
      requests.every((url) => !url.includes("/v13/deployments/www.withmurph.ai")),
    );
  });

  test("rejects exact Vercel production proof when any production domain is stale", async () => {
    const expectedGitSha = "b".repeat(40);
    await assert.rejects(
      () => verifyVercelProductionDeployment(
        {
          HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
          HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
          HOSTED_WEB_VERCEL_TOKEN: "token",
        },
        {
          deploymentUrl: "https://murph-exact.vercel.app",
          expectedGitSha,
        },
        async (url) => {
          if (url.includes("/v13/deployments/")) {
            return jsonFetchResponse({
              gitSource: { sha: expectedGitSha },
              id: "dpl_exact",
              projectId: "project-id",
              readyState: "READY",
              target: "production",
            });
          }
          if (url.includes("/domains")) {
            return jsonFetchResponse({
              domains: [
                { customEnvironmentId: null, gitBranch: null, name: "www.withmurph.ai" },
                { customEnvironmentId: null, gitBranch: null, name: "callbacks.withmurph.ai" },
              ],
              pagination: { next: null },
            });
          }
          if (url.includes("callbacks.withmurph.ai")) {
            return jsonFetchResponse({ deploymentId: "dpl_previous" });
          }
          return jsonFetchResponse({ deploymentId: "dpl_exact" });
        },
      ),
      /1 of 2 Vercel production custom domains do not resolve to the exact deployment/u,
    );
  });

  test("rejects an untrusted exact Vercel deployment before domain lookup", async () => {
    const expectedGitSha = "d".repeat(40);
    const trustedDeployment = {
      gitSource: { sha: expectedGitSha },
      id: "dpl_exact",
      projectId: "project-id",
      readyState: "READY",
      target: "production",
    };
    const cases = [
      {
        expectedError: /different project/u,
        response: { ...trustedDeployment, projectId: "other-project" },
      },
      {
        expectedError: /not a production deployment/u,
        response: { ...trustedDeployment, target: "preview" },
      },
      {
        expectedError: /not ready/u,
        response: { ...trustedDeployment, readyState: "BUILDING" },
      },
      {
        expectedError: /gitSource\.sha does not match DEPLOYED_SHA/u,
        response: { ...trustedDeployment, gitSource: { sha: "e".repeat(40) } },
      },
    ];

    for (const testCase of cases) {
      let listedDomains = false;
      await assert.rejects(
        () => verifyVercelProductionDeployment(
          {
            HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
            HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
            HOSTED_WEB_VERCEL_TOKEN: "token",
          },
          {
            deploymentUrl: "https://murph-exact.vercel.app",
            expectedGitSha,
          },
          async (url) => {
            if (url.includes("/domains")) listedDomains = true;
            return jsonFetchResponse(testCase.response);
          },
        ),
        testCase.expectedError,
      );
      assert.equal(listedDomains, false);
    }
  });

  test("rejects malformed exact Vercel deployment authority before provider access", async () => {
    let requested = false;
    const environment = {
      HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
      HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
      HOSTED_WEB_VERCEL_TOKEN: "token",
    };
    const fetchImpl = async () => {
      requested = true;
      return jsonFetchResponse({});
    };

    await assert.rejects(
      () => verifyVercelProductionDeployment(
        environment,
        {
          deploymentUrl: "https://murph-exact.vercel.app/path",
          expectedGitSha: "f".repeat(40),
        },
        fetchImpl,
      ),
      /origin-only HTTPS deployment URL/u,
    );
    await assert.rejects(
      () => verifyVercelProductionDeployment(
        environment,
        {
          deploymentUrl: "https://murph-exact.vercel.app",
          expectedGitSha: "not-a-sha",
        },
        fetchImpl,
      ),
      /exact lowercase 40-character Git SHA/u,
    );
    assert.equal(requested, false);
  });

  test("requires Vercel protection for generated production deployment URLs", async () => {
    const environment = {
      HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
      HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
      HOSTED_WEB_VERCEL_TEAM_ID: "team-id",
      HOSTED_WEB_VERCEL_TOKEN: "token",
    };
    const projectUrl =
      "https://api.vercel.com/v9/projects/project-id?teamId=team-id";
    const protectedTypes = [
      "all_except_custom_domains",
      "prod_deployment_urls_and_all_previews",
    ];

    for (const deploymentType of protectedTypes) {
      const requests: Array<{
        authorization: string | undefined;
        url: string;
      }> = [];
      const result = await verifyVercelProductionDeploymentProtection(
        environment,
        async (url, init) => {
          requests.push({
            authorization:
              init?.headers === undefined
                ? undefined
                : new Headers(init.headers).get("authorization") ?? undefined,
            url,
          });
          if (url.includes("/v4/aliases/")) return jsonFetchResponse({ deploymentId: "dpl_123" });
          if (url.includes("/v13/deployments/")) return jsonFetchResponse({ projectId: "project-id" });
          return jsonFetchResponse({ ssoProtection: { deploymentType } });
        },
      );

      assert.equal(result, deploymentType);
      assert.equal(requests.length, 3);
    }

    for (const response of [
      {},
      { ssoProtection: null },
      { ssoProtection: { deploymentType: "all" } },
      { ssoProtection: { deploymentType: "preview" } },
    ]) {
      await assert.rejects(
        () =>
          verifyVercelProductionDeploymentProtection(
            environment,
            async (url) => {
              if (url.includes("/v4/aliases/")) return jsonFetchResponse({ deploymentId: "dpl_123" });
              if (url.includes("/v13/deployments/")) return jsonFetchResponse({ projectId: "project-id" });
              return jsonFetchResponse(response);
            },
          ),
        /Standard or All Except Custom Domains protection/u,
      );
    }
  });

  test("rejects an alias deployment from a different project before protection lookup", async () => {
    const environment = {
      HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
      HOSTED_WEB_VERCEL_PROJECT_ID: "expected-project",
      HOSTED_WEB_VERCEL_TOKEN: "token",
    };
    let projectRequested = false;
    await assert.rejects(
      () => verifyVercelProductionDeploymentProtection(environment, async (url) => {
        if (url.includes("/v4/aliases/")) return jsonFetchResponse({ deploymentId: "dpl_123" });
        if (url.includes("/v13/deployments/")) return jsonFetchResponse({ projectId: "actual-project" });
        projectRequested = true;
        return jsonFetchResponse({ ssoProtection: { deploymentType: "all_except_custom_domains" } });
      }),
      /different project/u,
    );
    assert.equal(projectRequested, false);
  });

  test("aborts a hung Vercel fetch at the bounded deadline", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const pendingFetch = (_url: string, init?: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true });
      });
      const request = resolveVercelProductionAliasSha({
        HOSTED_WEB_PRODUCTION_BASE_URL: "https://www.withmurph.ai",
        HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
        HOSTED_WEB_VERCEL_TOKEN: "token",
      }, pendingFetch);
      const outcome = request.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      await assert.match((await outcome as Error).message, /timed out after 15000ms/u);
      assert.equal(aborted, true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps package build non-mutating and keeps Vercel deploy migrations automatic", async () => {
    const packageJson = JSON.parse(
      await readFile(path.join(appRoot, "package.json"), "utf8"),
    ) as {
      scripts?: Record<string, string>;
    };
    const vercelJson = JSON.parse(
      await readFile(path.join(appRoot, "vercel.json"), "utf8"),
    ) as {
      buildCommand?: string;
      git?: {
        deploymentEnabled?: Record<string, boolean>;
      };
      ignoreCommand?: unknown;
    };
    const verifyFastScript = await readFile(
      path.join(appRoot, "scripts", "verify-fast.sh"),
      "utf8",
    );
    const productionNextBuildScript = await readFile(
      path.join(appRoot, "scripts", "run-production-next-build.sh"),
      "utf8",
    );

    const scripts = packageJson.scripts ?? {};
    const buildScript = scripts.build ?? "";
    const prismaBuildScript = scripts["prisma:generate:build"] ?? "";
    const typecheckScript = scripts.typecheck ?? "";
    const preparedTypecheckScript = scripts["typecheck:prepared"] ?? "";
    const watchTypecheckScript = scripts["typecheck:watch"] ?? "";
    const contractMigrationScript =
      scripts["release:production:contract-migrate"] ?? "";
    const releaseMigrationScript = scripts["release:production:migrate"] ?? "";
    const deploymentProtectionScript =
      scripts["release:production:verify-deployment-protection"] ?? "";
    const exactDeploymentVerificationScript =
      scripts["release:production:verify-exact-deployment"] ?? "";

    assert.match(buildScript, /pnpm prisma:generate:build/u);
    assert.doesNotMatch(buildScript, /pnpm prisma:generate(?=\s|&&|$)/u);
    assert.equal(
      prismaBuildScript,
      "pnpm --dir ../.. exec tsx apps/web/scripts/prepare-prisma-client-for-build.ts",
    );
    assert.match(buildScript, /pnpm typecheck:prepared/u);
    assert.match(buildScript, /pnpm changelog:generate/u);
    assert.match(buildScript, /bash scripts\/run-production-next-build\.sh/u);
    assert.doesNotMatch(buildScript, /&& next build &&/u);
    assert.equal(
      typecheckScript,
      "pnpm health-commons:generate && pnpm prisma:generate && pnpm typecheck:prepared",
    );
    assert.equal(
      preparedTypecheckScript,
      "pnpm changelog:generate && pnpm --dir ../.. exec tsx scripts/ensure-next-route-type-stubs.ts apps/web && node ../../scripts/run-typescript.mjs web -p tsconfig.json --pretty false",
    );
    assert.equal(
      watchTypecheckScript,
      "pnpm changelog:generate && pnpm health-commons:generate && pnpm prisma:generate && pnpm --dir ../.. exec tsx scripts/ensure-next-route-type-stubs.ts apps/web && node ../../scripts/run-typescript.mjs watch -p tsconfig.json --pretty false --watch --tsBuildInfoFile typecheck.watch.tsbuildinfo",
    );
    assert.match(
      exactDeploymentVerificationScript,
      /verify-vercel-production-deployment\.ts/u,
    );
    assert.match(
      buildScript,
      /pnpm typecheck:prepared && bash scripts\/run-production-next-build\.sh/u,
    );
    assert.match(buildScript, /^pnpm public-routes:waf-check/u);
    assert.doesNotMatch(buildScript, /run-with-host-verification-slot/u);
    assert.match(productionNextBuildScript, /^#!\/usr\/bin\/env bash\nset -euo pipefail$/mu);
    assert.match(productionNextBuildScript, /parent_old_space_mb=1024/u);
    assert.match(productionNextBuildScript, /build_worker_old_space_mb=3072/u);
    assert.match(productionNextBuildScript, /\.\.\/\.\.\/scripts\/run-typescript\.mjs web/u);
    assert.match(
      productionNextBuildScript,
      /build_cache_epoch=webpack-next-16\.3-v6-isolated-worker-no-webpack-cache/u,
    );
    assert.doesNotMatch(productionNextBuildScript, /webpack_cache_dir/u);
    assert.match(
      productionNextBuildScript,
      /node \.\.\/\.\.\/scripts\/rm-paths\.mjs \.next\/cache/u,
    );
    assert.match(productionNextBuildScript, /murph-production-build-epoch/u);
    assert.match(
      productionNextBuildScript,
      /sed -E 's\/\(\^\|\[\[:space:\]\]\)--max\[-_\]old\[-_\]space\[-_\]size/u,
    );
    assert.match(
      productionNextBuildScript,
      /require\.resolve\("next\/dist\/bin\/next"\)/u,
    );
    assert.match(
      productionNextBuildScript,
      /node scripts\/run-next-with-worker-options\.mts "\$worker_node_options" "\$next_bin" build --webpack/u,
    );
    assert.doesNotMatch(productionNextBuildScript, /\.next\/cache\/webpack/u);

    // Vercel owns the production build lifecycle. The application does not
    // add a second deadline or route production through the local host slot.
    const vercelBuildScript = await readFile(
      path.join(appRoot, "scripts", "vercel-build.sh"),
      "utf8",
    );
    assert.doesNotMatch(vercelBuildScript, /MURPH_VERIFY_HOST_COMMAND_TIMEOUT_MS/u);
    assert.doesNotMatch(productionNextBuildScript, /timeout /u);
    assert.doesNotMatch(productionNextBuildScript, /VERCEL/u);
    const verificationSlotScript = await readFile(
      path.join(appRoot, "..", "..", "scripts", "run-with-host-verification-slot.mjs"),
      "utf8",
    );
    assert.doesNotMatch(verificationSlotScript, /MURPH_VERIFY_HOST_COMMAND_TIMEOUT_MS/u);
    assert.doesNotMatch(verificationSlotScript, /reapCommandProcessGroup/u);

    // apps/web/README.md § "Production build memory guard" is the single prose
    // owner of the mutable runner contract (cache policy, epoch stamping, and
    // the production watchdog). Secondary guidance documents keep only
    // purpose-level statements plus a reference to that owner, so drift like a
    // stale "preserves ordinary warm caching" claim cannot recur unnoticed.
    const readmeDoc = await readFile(path.join(appRoot, "README.md"), "utf8");
    const repoRoot = path.join(appRoot, "..", "..");
    const verificationDoc = await readFile(
      path.join(repoRoot, "agent-docs", "operations", "verification-and-runtime.md"),
      "utf8",
    );
    const testingCiMapDoc = await readFile(
      path.join(repoRoot, "agent-docs", "references", "testing-ci-map.md"),
      "utf8",
    );
    assert.match(readmeDoc, /## Production build memory guard/u);
    assert.match(readmeDoc, /Vercel owns cancellation and build deadlines/u);
    assert.match(readmeDoc, /disables Webpack's production cache/u);
    for (const [docName, doc] of [
      ["verification-and-runtime.md", verificationDoc],
      ["testing-ci-map.md", testingCiMapDoc],
    ] as const) {
      assert.match(
        doc,
        /Production\s+build memory guard/u,
        `${docName} must reference the owner`,
      );
      for (const copiedMechanic of [
        /preserves ordinary warm caching/u,
        /15-minute `timeout`/u,
        /kill-after/u,
        /SIGKILL 30/u,
        // The deadline is owned by vercel-build.sh arming plus the shared
        // supervisor; secondary guidance must not assign watchdog ownership
        // or behavioral authority to the build runner.
        /watchdog/u,
        /behavioral authority/u,
      ]) {
        assert.doesNotMatch(
          doc,
          copiedMechanic,
          `${docName} must not copy mutable runner mechanics (${String(copiedMechanic)})`,
        );
      }
    }
    assert.match(productionNextBuildScript, /compiler=webpack/u);
    assert.match(
      verifyFastScript,
      /local next_build_command=\(bash "\$script_dir\/run-production-next-build\.sh"\)/u,
    );
    assert.doesNotMatch(buildScript, /migrate:production/u);
    assert.doesNotMatch(buildScript, /release:production:contract-migrate/u);
    assert.doesNotMatch(buildScript, /release:production:migrate/u);
    assert.doesNotMatch(buildScript, /run-production-migrations/u);
    assert.ok(
      buildScript.indexOf("pnpm prisma:generate:build") <
        buildScript.indexOf("run-production-next-build.sh"),
      "non-mutating build prep must finish before next build",
    );
    assert.ok(
      buildScript.indexOf("pnpm changelog:generate") <
        buildScript.indexOf("pnpm typecheck:prepared"),
      "the changelog module must exist before the TypeScript source check",
    );
    assert.ok(
      buildScript.indexOf("pnpm typecheck:prepared") <
        buildScript.indexOf("run-production-next-build.sh"),
      "the TypeScript 7 source check must finish before Next validates its generated contracts",
    );
    assert.match(verifyFastScript, /^set -euo pipefail$/mu);
    assert.match(
      verifyFastScript,
      /run_timed_step "TypeScript 7 typecheck" run_typescript_typecheck/u,
    );
    assert.match(
      verifyFastScript,
      /hosted_web_verify_skip_typecheck="\$\{MURPH_HOSTED_WEB_VERIFY_SKIP_TYPECHECK:-0\}"/u,
    );
    assert.match(
      verifyFastScript,
      /MURPH_HOSTED_WEB_VERIFY_SKIP_TYPECHECK must be 0 or 1/u,
    );
    assert.match(
      verifyFastScript,
      /run_typescript_typecheck\(\) \{[\s\S]*?"\$hosted_web_verify_skip_typecheck" == "1"[\s\S]*?return 0[\s\S]*?pnpm typecheck:prepared[\s\S]*?\n\}/u,
    );
    assert.equal(
      verifyFastScript.match(/run_timed_step "next build" run_next_build/gu)?.length,
      4,
      "skipping the TypeScript 7 source check must preserve every Next build path",
    );
    const hostSlotGuardIndex = verifyFastScript.indexOf(
      'if [[ "$shared_host_mode" == "1" && "${MURPH_VERIFY_HOST_SLOT_HELD:-0}" != "1" ]]',
    );
    assert.ok(
      hostSlotGuardIndex >= 0,
      "shared-host admission must remain present",
    );
    assert.ok(
      verifyFastScript.includes(
        'verify_step_parallel_default="$([[ -n "${CI:-}" || "$shared_host_mode" == "1" ]] && echo 0 || echo 1)"',
      ),
      "shared-host verification must default its internal steps to serial execution",
    );
    assert.match(
      verifyFastScript,
      /-z "\$\{CI:-\}" && -n "\$\{CODEX_THREAD_ID:-\}"/u,
      "Codex app verification must join shared-host admission by default",
    );
    assert.equal(
      contractMigrationScript,
      "pnpm --dir ../.. exec tsx apps/web/scripts/run-production-contract-migrations.ts",
    );
    assert.equal(
      releaseMigrationScript,
      // The migration entrypoint imports @murphai/hosted-execution/env at
      // module load, and on Vercel migrations run before `pnpm build`, so the
      // package's dist output must be built first or the deploy fails.
      "pnpm --dir ../../packages/hosted-execution build && pnpm --dir ../.. exec tsx apps/web/scripts/run-production-migrations.ts",
    );
    assert.equal(
      deploymentProtectionScript,
      "pnpm --dir ../.. exec tsx apps/web/scripts/verify-vercel-production-deployment-protection.ts",
    );
    assert.equal(
      vercelJson.buildCommand,
      "sh scripts/vercel-build.sh",
    );
    assert.equal(vercelJson.ignoreCommand, undefined);
    assert.deepEqual(vercelJson.git, {
      deploymentEnabled: {
        "**": false,
        main: true,
      },
    });
    assert.equal(scripts["vercel:deploy:prebuilt"], undefined);
    assert.equal(scripts["migrate:production:prebuild"], undefined);
    assert.equal(
      scripts["prisma:migrate:deploy"],
      "pnpm --dir ../.. exec tsx apps/web/scripts/run-prisma-migrate-deploy.ts",
    );
    assert.deepEqual(hostedWebPrismaMigrateDeployCommand.args, [
      "--dir",
      "apps/web",
      "exec",
      "prisma",
      "migrate",
      "deploy",
    ]);
  });

  test("runs hosted web contract migrations after successful production deployment status", async () => {
    const workflowRoot = path.resolve(appRoot, "..", "..");
    const workflow = await readFile(
      path.join(workflowRoot, ".github/workflows/hosted-web-contract-migrations.yml"),
      "utf8",
    );

    assert.match(workflow, /deployment_status/u);
    assert.match(workflow, /workflow_dispatch/u);
    assert.match(workflow, /deployed_sha/u);
    assert.match(workflow, /deployment_url/u);
    assert.match(workflow, /github\.event_name == 'workflow_dispatch'/u);
    assert.match(workflow, /github\.event\.deployment_status\.state == 'success'/u);
    assert.match(
      workflow,
      /github\.event\.deployment_status\.description == 'Deployment has completed'/u,
    );
    assert.match(workflow, /deployment_status\.creator\.login == 'vercel\[bot\]'/u);
    assert.match(workflow, /deployment\.creator\.login == 'vercel\[bot\]'/u);
    assert.match(workflow, /environment: production/u);
    assert.match(workflow, /timeout-minutes: 20/u);
    assert.doesNotMatch(workflow, /concurrency:/u);
    assert.doesNotMatch(workflow, /cancel-in-progress/u);
    assert.doesNotMatch(workflow, /hosted-web-contract-migrations-production/u);
    assert.match(workflow, /github\.event\.deployment\.sha \|\| inputs\.deployed_sha/u);
    assert.match(
      workflow,
      /github\.event\.deployment_status\.environment_url \|\| inputs\.deployment_url/u,
    );
    assert.match(workflow, /fetch-depth: 0/u);
    assert.match(workflow, /ref: main/u);
    assert.match(workflow, /needs: deployment-revision\s+if: \$\{\{ needs\.deployment-revision\.outputs\.current == 'true'/u);
    assert.doesNotMatch(workflow, /alias_host=/u);
    assert.doesNotMatch(workflow, /alias_url=/u);
    assert.doesNotMatch(workflow, /data\?\.meta\?\.githubCommitSha/u);
    assert.doesNotMatch(workflow, /meta\.githubCommitSha/u);
    assert.match(workflow, /HOSTED_WEB_VERCEL_TOKEN/u);
    assert.match(workflow, /HOSTED_WEB_VERCEL_PROJECT_ID/u);
    assert.match(workflow, /HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS/u);
    assert.match(
      workflow,
      /vars\.HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS \|\| '300'/u,
    );
    assert.match(
      workflow,
      /sleep "\$\{HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS\}"/u,
    );
    assert.doesNotMatch(workflow, /steps\.production-branch\.outputs/u);
    assert.doesNotMatch(workflow, /steps\.current-production\.outputs/u);
    assert.doesNotMatch(workflow, /deployment\.ref == 'main'/u);
    assert.match(workflow, /release:production:contract-migrate/u);
    assert.doesNotMatch(workflow, /release:production:verify-exact-deployment/u);
    const productionProofStep = extractWorkflowStep(
      workflow,
      "Verify current Vercel production deployment",
    );
    const contractMigrationStep = extractWorkflowStep(
      workflow,
      "Apply contract migrations",
    );
    assert.match(productionProofStep, /HOSTED_WEB_VERCEL_TOKEN/u);
    assert.match(productionProofStep, /echo 'verified=true' >> "\$GITHUB_OUTPUT"/u);
    assert.doesNotMatch(productionProofStep, /DIRECT_DATABASE_URL/u);
    assert.match(contractMigrationStep, /if: \$\{\{ steps\.production\.outputs\.verified == 'true'/u);
    assert.match(contractMigrationStep, /DIRECT_DATABASE_URL: \$\{\{ secrets\.HOSTED_WEB_DIRECT_DATABASE_URL \}\}/u);
    assert.match(contractMigrationStep, /MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS: "1"/u);
    assert.match(contractMigrationStep, /MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS: "1"/u);
    const gate = "source scripts/require-current-web-deployment.sh --verify-vercel";
    const drain = productionProofStep.indexOf('sleep "${HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS}"');
    assert.ok(productionProofStep.indexOf(gate) >= 0 && productionProofStep.indexOf(gate) < drain);
    assert.ok(productionProofStep.lastIndexOf(gate) > drain);
    assert.ok(contractMigrationStep.includes(`${gate}\n          pnpm --dir apps/web release:production:contract-migrate`));
    const productionProofRun = extractWorkflowRunScript(productionProofStep);
    const contractMigrationRun = extractWorkflowRunScript(contractMigrationStep);
    const shellFixture = await mkdtemp(
      path.join(tmpdir(), "murph-contract-migration-workflow-"),
    );
    try {
      const pnpmStub = path.join(shellFixture, "pnpm");
      const callsFile = path.join(shellFixture, "calls.txt");
      await writeFile(
        pnpmStub,
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" != *"release:production:contract-migrate"* && -n "\${DIRECT_DATABASE_URL:-}\${MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS:-}\${MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS:-}" ]]; then
  echo 'verifier received database authority' >&2
  exit 96
fi
if [[ "$*" == *"resolve-vercel-production-alias-sha.ts"* ]]; then
  printf '%s\\n' "\${STUB_CURRENT_SHA}"
elif [[ "$*" == *"release:production:verify-exact-deployment"* ]]; then
  printf '\\n> @murphai/hosted-web@1.0.0 release:production:verify-exact-deployment /workspace/apps/web\\n'
  printf '> pnpm --dir ../.. exec tsx apps/web/scripts/verify-vercel-production-deployment.ts\\n\\n'
  printf 'verify\\n' >> "\${STUB_CALLS_FILE}"
  printf '%s\\n' "\${DEPLOYED_SHA}"
elif [[ "$*" == *"exec tsx scripts/verify-vercel-production-deployment.ts"* ]]; then
  if [[ "\${STUB_VERIFIER_AVAILABLE:-1}" != "1" ]]; then
    if [[ -n "\${DIRECT_DATABASE_URL:-}" || -n "\${MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS:-}" || -n "\${MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS:-}" ]]; then
      printf 'pre-floor verifier failure exposed database migration authority\\n' >&2
      exit 96
    fi
    printf 'Cannot find module scripts/verify-vercel-production-deployment.ts\\n' >&2
    exit 98
  fi
  printf 'verify\\n' >> "\${STUB_CALLS_FILE}"
  printf '%s\\n' "\${STUB_EXACT_SHA:-$DEPLOYED_SHA}"
elif [[ "$*" == *"release:production:contract-migrate"* ]]; then
  [[ -n "\${DIRECT_DATABASE_URL:-}" && "\${MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS:-}" == 1 && "\${MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS:-}" == 1 ]]
  printf 'migrate\\n' >> "\${STUB_CALLS_FILE}"
else
  printf 'unexpected pnpm invocation: %s\\n' "$*" >&2
  exit 97
fi
`,
      );
      await chmod(pnpmStub, 0o700);

      const deployedSha = "f".repeat(40);
      const gitStub = path.join(shellFixture, "git");
      await writeFile(gitStub, `#!/bin/sh
[ -z "\${DIRECT_DATABASE_URL:-}\${MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS:-}\${MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS:-}\${HOSTED_WEB_VERCEL_TOKEN:-}" ] || exit 96
case "$1" in
  fetch) exit "\${STUB_FETCH_STATUS:-0}";;
  rev-parse)
    if [ -n "\${STUB_MAIN_AFTER_VERIFY:-}" ] && [ -f "$STUB_CALLS_FILE" ]; then
      echo "$STUB_MAIN_AFTER_VERIFY"
    else
      echo "\${STUB_MAIN_SHA:-$DEPLOYED_SHA}"
    fi;;
  merge-base) exit "\${STUB_ANCESTRY_STATUS:-1}";;
  *) exit 64;;
esac
`);
      await chmod(gitStub, 0o700);
      const shellEnvironment = {
        ...process.env,
        PATH: `${shellFixture}:${process.env.PATH ?? ""}`,
        DEPLOYED_SHA: deployedSha,
        GITHUB_OUTPUT: path.join(shellFixture, "output"),
      };
      const revisionRun = extractWorkflowRunScript(extractWorkflowStep(
        workflow.split("  production-contract-migrations:")[0]!, "Verify deployed commit is current main",
      ));
      const checkRevision = (env: Record<string, string>) => spawnSync("bash", ["-c", revisionRun], {
        cwd: workflowRoot, env: { ...shellEnvironment, ...env }, encoding: "utf8",
      });
      const newerMain = { STUB_MAIN_SHA: "a".repeat(40), STUB_ANCESTRY_STATUS: "0" };
      assert.equal(checkRevision(newerMain).status, 0);
      assert.equal(checkRevision({ STUB_MAIN_SHA: newerMain.STUB_MAIN_SHA }).status, 1);
      assert.equal(checkRevision({ STUB_FETCH_STATUS: "7" }).status, 7);
      await assert.rejects(readFile(shellEnvironment.GITHUB_OUTPUT), /ENOENT/u);
      assert.equal(checkRevision({}).status, 0);
      assert.equal(await readFile(shellEnvironment.GITHUB_OUTPUT, "utf8"), "current=true\n");
      const runProductionProofBody = (verifierAvailable: boolean) => spawnSync(
        "bash",
        ["-c", productionProofRun],
        {
          cwd: workflowRoot,
          encoding: "utf8",
          env: {
            ...shellEnvironment,
            DIRECT_DATABASE_URL: undefined,
            HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS: "0",
            HOSTED_WEB_PRODUCTION_BASE_URL: "https://production.example.test",
            HOSTED_WEB_VERCEL_PROJECT_ID: "project-id",
            HOSTED_WEB_VERCEL_TOKEN: "token",
            MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS: undefined,
            MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS: undefined,
            STUB_CALLS_FILE: callsFile,
            STUB_CURRENT_SHA: deployedSha,
            STUB_VERIFIER_AVAILABLE: verifierAvailable ? "1" : "0",
          },
        },
      );

      const preFloorProof = runProductionProofBody(false);
      assert.equal(preFloorProof.status, 98);
      assert.match(preFloorProof.stderr, /Cannot find module/u);
      assert.doesNotMatch(preFloorProof.stderr, /exposed database migration authority/u);
      await assert.rejects(() => readFile(callsFile, "utf8"), /ENOENT/u);

      const floorOrNewerProof = runProductionProofBody(true);
      assert.equal(floorOrNewerProof.status, 0, floorOrNewerProof.stderr);
      assert.equal(await readFile(callsFile, "utf8"), "verify\nverify\n");
      await rm(callsFile, { force: true });

      const runWorkflowBody = (currentSha: string, revision: Record<string, string> = {}) => spawnSync(
        "bash",
        ["-c", contractMigrationRun],
        {
          cwd: workflowRoot,
          encoding: "utf8",
          env: {
            ...shellEnvironment,
            DIRECT_DATABASE_URL: "postgresql://test.invalid/release",
            MURPH_REQUIRE_DIRECT_DATABASE_URL_FOR_MIGRATIONS: "1",
            MURPH_RUN_HOSTED_WEB_CONTRACT_MIGRATIONS: "1",
            STUB_CALLS_FILE: callsFile,
            ...revision,
            STUB_CURRENT_SHA: currentSha,
            STUB_VERIFIER_AVAILABLE: "1",
          },
        },
      );

      const currentMismatch = runWorkflowBody("e".repeat(40));
      assert.equal(currentMismatch.status, 1);
      assert.match(currentMismatch.stdout, /::error::/u);
      await assert.rejects(() => readFile(callsFile, "utf8"), /ENOENT/u);

      const exactDeploymentMismatch = runWorkflowBody(deployedSha, { STUB_EXACT_SHA: "d".repeat(40) });
      assert.equal(exactDeploymentMismatch.status, 1);
      assert.equal(await readFile(callsFile, "utf8"), "verify\n");
      await rm(callsFile);

      const staleBeforeSql = runWorkflowBody(deployedSha, newerMain);
      assert.equal(staleBeforeSql.status, 0, staleBeforeSql.stderr);
      await assert.rejects(readFile(callsFile), /ENOENT/u);

      const supersededDuringProof = runWorkflowBody(deployedSha, {
        STUB_MAIN_AFTER_VERIFY: newerMain.STUB_MAIN_SHA,
        STUB_ANCESTRY_STATUS: "0",
      });
      assert.equal(supersededDuringProof.status, 0, supersededDuringProof.stderr);
      assert.equal(await readFile(callsFile, "utf8"), "verify\n");
      await rm(callsFile);

      const exactMatch = runWorkflowBody(deployedSha);
      assert.equal(exactMatch.status, 0, exactMatch.stderr);
      assert.equal(await readFile(callsFile, "utf8"), "verify\nmigrate\n");
      await rm(callsFile, { force: true });
    } finally {
      await rm(shellFixture, { force: true, recursive: true });
    }

    const nodeVersion = workflow.match(/node-version:\s*([^\s#]+)/u)?.[1] ?? "";
    const escapedNodeVersion = nodeVersion.replaceAll(".", "\\.");
    const workspaceConfig = await readFile(
      path.join(workflowRoot, "pnpm-workspace.yaml"),
      "utf8",
    );

    assert.doesNotMatch(workflow, /node-version-file/u);
    assert.match(nodeVersion, /^\d+\.\d+\.\d+$/u);
    assert.match(
      workspaceConfig,
      new RegExp(`^nodeVersion: ${escapedNodeVersion}$`, "mu"),
    );
  });

  test("registers only the approved Vercel cron routes", async () => {
    const vercelJson = JSON.parse(
      await readFile(path.join(appRoot, "vercel.json"), "utf8"),
    ) as {
      crons?: Array<{
        path?: string;
        schedule?: string;
      }>;
    };

    const cronPaths = (vercelJson.crons ?? []).map((cron) => cron.path).sort();

    assert.deepEqual(cronPaths, [
      "/api/game/v1/health/feed",
      "/api/internal/device-sync/apple-health-reopen-push/cron",
      "/api/internal/health/age-texts/cron",
      "/api/internal/health/commitment-texts/cron",
      "/api/internal/health/win-texts/cron",
      "/api/internal/hosted-execution/product-feedback/digest/cron",
      "/api/internal/hosted-execution/retention/control-plane/cron",
      "/api/internal/hosted-execution/retention/external/cron",
      "/api/internal/hosted-execution/retention/nonces/cron",
      "/api/internal/hosted-execution/retention/runtime/cron",
      "/api/internal/hosted-growth/snapshot/cron",
      "/api/internal/hosted-growth/usage-referral/cron",
      "/api/internal/hosted-onboarding/linq/contact-card/cron",
      "/api/internal/hosted-onboarding/linq/health/cron",
      "/api/internal/hosted-onboarding/stripe/cron",
      "/api/internal/hosted-runtime/latency-alert/cron",
    ]);
    assert.equal(
      vercelJson.crons?.find((cron) => cron.path === "/api/internal/health/age-texts/cron")?.schedule,
      "*/5 * * * *",
    );
    assert.deepEqual(
      (vercelJson.crons ?? [])
        .filter((cron) => cron.path?.includes("/retention/"))
        .sort((left, right) =>
          (left.path ?? "").localeCompare(right.path ?? "")
        ),
      [
        {
          path: "/api/internal/hosted-execution/retention/control-plane/cron",
          schedule: "20 * * * *",
        },
        {
          path: "/api/internal/hosted-execution/retention/external/cron",
          schedule: "2-59/5 * * * *",
        },
        {
          path: "/api/internal/hosted-execution/retention/nonces/cron",
          schedule: "5 * * * *",
        },
        {
          path: "/api/internal/hosted-execution/retention/runtime/cron",
          schedule: "50 * * * *",
        },
      ],
    );
    assert.deepEqual(
      (vercelJson.crons ?? []).find(
        (cron) =>
          cron.path
            === "/api/internal/hosted-execution/product-feedback/digest/cron",
      ),
      {
        path: "/api/internal/hosted-execution/product-feedback/digest/cron",
        schedule: "*/10 22,23 * * *",
      },
    );
    assert.deepEqual(
      (vercelJson.crons ?? []).find(
        (cron) =>
          cron.path === "/api/internal/hosted-growth/usage-referral/cron",
      ),
      {
        path: "/api/internal/hosted-growth/usage-referral/cron",
        schedule: "*/5 * * * *",
      },
    );
    assert.deepEqual(
      (vercelJson.crons ?? []).find(
        (cron) => cron.path === "/api/internal/hosted-onboarding/stripe/cron",
      ),
      {
        path: "/api/internal/hosted-onboarding/stripe/cron",
        schedule: "* * * * *",
      },
    );
    assert.deepEqual(
      (vercelJson.crons ?? []).find(
        (cron) => cron.path === "/api/game/v1/health/feed",
      ),
      {
        path: "/api/game/v1/health/feed",
        schedule: "* * * * *",
      },
    );
    assert.deepEqual(
      (vercelJson.crons ?? []).find(
        (cron) =>
          cron.path === "/api/internal/hosted-runtime/latency-alert/cron",
      ),
      {
        path: "/api/internal/hosted-runtime/latency-alert/cron",
        schedule: "*/5 * * * *",
      },
    );
    assert.ok(!cronPaths.includes("/api/internal/device-sync/dirty-sweeper/cron"));
  });

  test("enables only production deployments", async () => {
    const vercelJson = JSON.parse(
      await readFile(path.join(appRoot, "vercel.json"), "utf8"),
    ) as {
      git?: {
        deploymentEnabled?: Record<string, boolean>;
      };
    };

    const deploymentEnabled = vercelJson.git?.deploymentEnabled;
    assert.deepEqual(deploymentEnabled, {
      main: true,
      "**": false,
    });

    const isDeploymentEnabled = (branch: string): boolean => {
      const matchingRules = Object.entries(deploymentEnabled ?? {}).filter(
        ([pattern]) => path.matchesGlob(branch, pattern),
      );
      return (
        matchingRules.length === 0
        || matchingRules.some(([, enabled]) => enabled)
      );
    };

    assert.equal(isDeploymentEnabled("main"), true);
    for (const branch of [
      "release",
      "frog/sync",
      "codex/warm-standby-experiment",
      "fix/checkpoint-empty-probe-liveness",
    ]) {
      assert.equal(isDeploymentEnabled(branch), false, branch);
    }
  });

  test("generates Prisma before direct local Next dev starts", async () => {
    const packageJson = JSON.parse(
      await readFile(path.join(appRoot, "package.json"), "utf8"),
    ) as {
      scripts?: Record<string, string>;
    };

    const devLocalEnvScript = packageJson.scripts?.["dev:local-env"] ?? "";

    assert.match(devLocalEnvScript, /pnpm prisma:generate/u);
    assert.match(devLocalEnvScript, /apps\/web\/scripts\/dev-local\.ts/u);
    assert.ok(
      devLocalEnvScript.indexOf("pnpm prisma:generate")
        < devLocalEnvScript.indexOf("apps/web/scripts/dev-local.ts"),
      "Prisma client generation must finish before Next dev evaluates route modules",
    );
  });
});

async function writeMigrationSql(
  migrationsDir: string,
  migrationId: string,
  sql: string,
): Promise<void> {
  const migrationDir = path.join(migrationsDir, migrationId);
  await mkdir(migrationDir, { recursive: true });
  await writeFile(path.join(migrationDir, "migration.sql"), sql);
}

function extractWorkflowStep(workflow: string, stepName: string): string {
  const marker = `      - name: ${stepName}`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `workflow step was not found: ${stepName}`);

  const nextStep = workflow.indexOf("\n      - name: ", start + marker.length);
  return nextStep === -1 ? workflow.slice(start) : workflow.slice(start, nextStep);
}

function extractWorkflowRunScript(step: string): string {
  const marker = "\n        run: |\n";
  const start = step.indexOf(marker);
  assert.notEqual(start, -1, "workflow step did not include a run block");

  return step
    .slice(start + marker.length)
    .split("\n")
    .map((line) => line.startsWith("          ") ? line.slice(10) : line)
    .join("\n");
}

function jsonFetchResponse(data: unknown): {
  ok: boolean;
  status: number;
  text(): Promise<string>;
} {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify(data);
    },
  };
}

class FakeContractMigrationDatabase implements HostedWebContractMigrationClient {
  readonly checksums = new Map<string, string>();
  readonly queries: string[] = [];
  connected = false;
  ended = false;

  constructor(
    private readonly options: {
      advisoryLockAcquired?: boolean;
    } = {},
  ) {}

  async connect(): Promise<void> {
    this.connected = true;
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  async query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }> {
    this.queries.push(text);

    if (text.includes("is_canonical_owner")) {
      return {
        rows: [
          {
            is_canonical_owner: true,
            owns_prisma_migration_ledger: true,
            prisma_migration_ledger_exists: true,
          },
        ],
      };
    }

    if (text.includes("pg_try_advisory_xact_lock")) {
      return {
        rows: [{ acquired: this.options.advisoryLockAcquired ?? true }],
      };
    }

    if (text.includes("SELECT checksum")) {
      const migrationId = String(values?.[0] ?? "");
      const checksum = this.checksums.get(migrationId);

      return {
        rows: checksum === undefined ? [] : [{ checksum }],
      };
    }

    if (text.includes("INSERT INTO")) {
      this.checksums.set(String(values?.[0] ?? ""), String(values?.[1] ?? ""));
    }

    return { rows: [] };
  }
}

describe("hosted web schema presence contract", () => {
  const contract: HostedWebSchemaContract = {
    enums: [{ name: "HostedPhoneCallResultNotificationChannel", values: ["telegram", "linq"] }],
    tables: [{ name: "phone_call", columns: ["id", "channel"] }],
  };

  test("passes a matching catalog and ignores extra database objects and cosmetic metadata", async () => {
    const catalog = {
      enums: [
        { name: contract.enums[0]!.name, values: ["telegram", "linq", "future"] },
        { name: "old_enum", values: ["old"] },
      ],
      tables: [
        { name: "phone_call", columns: ["id", "channel", "old_column"],
          defaults: { id: "different" }, indexes: ["different_name"],
          constraints: ["different_pk"], timestampPrecision: 6 },
        { name: "old_table", columns: ["id"] },
      ],
    };
    assert.deepEqual(findMissingHostedWebSchemaObjects(contract, contract), []);
    assert.deepEqual(findMissingHostedWebSchemaObjects(contract, catalog), []);
    let queries = 0;
    await assertHostedWebSchemaContract({
      async query(sql, values) {
        queries += 1;
        assert.match(sql, /LIMIT \$2/u);
        assert.equal(values?.[1], 1);
        return { rows: sql.includes("pg_catalog.pg_enum") ? catalog.enums : catalog.tables };
      },
    }, contract);
    assert.equal(queries, 2);
  });

  test("lists the missing enum value without catalog data or connection details", async () => {
    const catalog = {
      ...contract,
      enums: [{ name: contract.enums[0]!.name, values: ["telegram"] }],
    };
    assert.deepEqual(findMissingHostedWebSchemaObjects(contract, catalog), [
      'enum value "HostedPhoneCallResultNotificationChannel"."linq"',
    ]);
    await assert.rejects(() => assertHostedWebSchemaContract({
      async query(sql) {
        return { rows: sql.includes("pg_catalog.pg_enum") ? catalog.enums : catalog.tables };
      },
    }, contract), {
      message: 'Hosted web schema contract failed; missing database objects:\n- enum value "HostedPhoneCallResultNotificationChannel"."linq"',
    });
  });

  test("reports a missing enum or table once, and a missing column precisely", () => {
    assert.deepEqual(findMissingHostedWebSchemaObjects(contract, { enums: [], tables: [] }), [
      'enum "HostedPhoneCallResultNotificationChannel"',
      'table "phone_call"',
    ]);
    assert.deepEqual(findMissingHostedWebSchemaObjects(contract, {
      ...contract, tables: [{ name: "phone_call", columns: ["id"] }],
    }), ['column "phone_call"."channel"']);
  });

  test("fails catalog verification for a missing table or column", async () => {
    for (const tables of [[], [{ name: "phone_call", columns: ["id"] }]]) {
      await assert.rejects(() => assertHostedWebSchemaContract({
        async query(sql) {
          return { rows: sql.includes("pg_catalog.pg_enum") ? contract.enums : tables };
        },
      }, contract), {
        message: "Hosted web schema contract failed; missing database objects:\n- "
          + (tables.length === 0 ? 'table "phone_call"' : 'column "phone_call"."channel"'),
      });
    }
  });

  test("derives all enum, table and stored column mappings from schema, excluding relations", async () => {
    const expected = await readHostedWebSchemaContract(`
      datasource db {
        provider = "postgresql"
      }
      enum Channel {
        TELEGRAM @map("telegram")
        LINQ @map("linq")
        @@map("delivery_channel")
      }
      enum Unused {
        UNUSED
      }
      model Call {
        id String @id
        channel Channel @map("delivery_channel")
        ownerId String @map("owner_id")
        owner Owner @relation(fields: [ownerId], references: [id])
        @@map("phone_call")
      }
      model Owner {
        id String @id
        calls Call[]
      }
    `);
    assert.deepEqual(expected, {
      enums: [
        { name: "delivery_channel", values: ["telegram", "linq"] },
        { name: "Unused", values: ["UNUSED"] },
      ],
      tables: [
        { name: "phone_call", columns: ["id", "delivery_channel", "owner_id"] },
        { name: "Owner", columns: ["id"] },
      ],
    });
  });

  test("propagates schema failure after migration success and skips verification after migration failure", async () => {
    for (const migrationFails of [false, true]) {
      const events: string[] = [];
      await assert.rejects(() => runHostedWebPrismaMigrateDeploy(
        { DATABASE_URL: "postgresql://local.example.test/app" },
        async () => {
          events.push("migrate");
          if (migrationFails) throw new Error("migration failed");
        },
        {
          async verifyMigrationOwner() { events.push("owner"); },
          async verifySchemaContract() {
            events.push("schema");
            throw new Error("schema missing linq");
          },
        },
      ), { message: migrationFails ? "migration failed" : "schema missing linq" });
      assert.deepEqual(events, migrationFails ? ["owner", "migrate"] : ["owner", "migrate", "schema"]);
    }
  });
});

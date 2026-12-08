import os from "node:os";
import path from "node:path";
import { existsSync, promises as fs, readdirSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import {
  automationFrontmatterSchema,
  AUTOMATION_MANAGED_ROUTE_UNAVAILABLE_PAUSE_TAG,
  AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
  buildAutomationSupportSeriesTag,
} from "@murphai/contracts";

import { withHostedCanonicalWritePort } from "../src/operations/write-batch.ts";
import { normalizeId } from "../src/bank/shared.ts";
import { parseFrontmatterDocument } from "../src/frontmatter.ts";
import {
  resolveSlugMarkdownDocumentTarget,
  writeCanonicalMarkdownDocument,
} from "../src/markdown-documents.ts";
import {
  createAutomationForInputs,
  advanceAutomationDeviceActivityCursor,
  archiveAutomationIfActiveUntilElapsed,
  buildAutomationMarkdownPreview,
  listAutomations,
  patchAutomation,
  pauseAutomationForUnavailableRoute,
  readAutomation,
  readAutomationMarkdown,
  reconcileAutomationSupportSeriesNamespace,
  scaffoldAutomationPayload,
  showAutomation,
  upsertAutomation,
} from "../src/automation.ts";
import {
  reconcileAutomationSupportSeries as reconcileAutomationSupportSeriesFromPackageRoot,
} from "../src/index.ts";

async function createTempVaultRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "murph-core-markdown-"));
}

const tempRoots: string[] = [];

async function makeVaultRoot(): Promise<string> {
  const root = await createTempVaultRoot();
  tempRoots.push(root);
  return root;
}

type AutomationTestPayload = ReturnType<typeof scaffoldAutomationPayload> & {
  automationId?: string;
};

function createAutomationPayload(
  overrides: Partial<AutomationTestPayload> = {},
): AutomationTestPayload {
  return {
    ...scaffoldAutomationPayload(),
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0, tempRoots.length).map((root) =>
      fs.rm(root, { recursive: true, force: true })
    ),
  );
});

describe("markdown document primitives", () => {
  it("exports support-series reconciliation from the package root", () => {
    expect(reconcileAutomationSupportSeriesFromPackageRoot).toBeTypeOf("function");
  });

  it("rejects invalid automation assistant reasoning effort before writing", async () => {
    const vaultRoot = await makeVaultRoot();
    const invalidInput = JSON.parse(JSON.stringify({
      vaultRoot,
      ...createAutomationPayload(),
    }));
    invalidInput.assistantTargetOverride = {
      reasoningEffort: "hihg",
    };

    await expect(upsertAutomation(invalidInput)).rejects.toThrow(
      /assistantTargetOverride\.reasoningEffort must be one of low, medium, high, xhigh/u,
    );
    await expect(listAutomations({ vaultRoot })).resolves.toEqual({
      count: 0,
      items: [],
    });
  });

  it("keeps the existing slug by default and only renames when explicitly allowed", () => {
    const existingRecord = {
      recordId: "goal_01",
      slug: "sleep-quality",
      relativePath: "bank/goals/sleep-quality.md",
    };

    const stableTarget = resolveSlugMarkdownDocumentTarget({
      existingRecord,
      recordId: existingRecord.recordId,
      requestedSlug: "renamed-goal",
      defaultSlug: "renamed-goal",
      allowSlugUpdate: false,
      directory: "bank/goals",
      getRecordId: (record) => record.recordId,
      getRecordSlug: (record) => record.slug,
      getRecordRelativePath: (record) => record.relativePath,
      createRecordId: () => "goal_new",
    });

    expect(stableTarget).toEqual({
      recordId: "goal_01",
      slug: "sleep-quality",
      relativePath: "bank/goals/sleep-quality.md",
      created: false,
      previousRelativePath: undefined,
    });

    const renamedTarget = resolveSlugMarkdownDocumentTarget({
      existingRecord,
      recordId: existingRecord.recordId,
      requestedSlug: "renamed-goal",
      defaultSlug: "renamed-goal",
      allowSlugUpdate: true,
      directory: "bank/goals",
      getRecordId: (record) => record.recordId,
      getRecordSlug: (record) => record.slug,
      getRecordRelativePath: (record) => record.relativePath,
      createRecordId: () => "goal_new",
    });

    expect(renamedTarget).toEqual({
      recordId: "goal_01",
      slug: "renamed-goal",
      relativePath: "bank/goals/renamed-goal.md",
      created: false,
      previousRelativePath: "bank/goals/sleep-quality.md",
    });
  });

  it("writes markdown documents through one canonical path and cleans up renamed files", async () => {
    const vaultRoot = await makeVaultRoot();

    await writeCanonicalMarkdownDocument({
      vaultRoot,
      operationType: "test_markdown_seed",
      summary: "Seed markdown document",
      target: {
        relativePath: "bank/test/original.md",
        created: true,
      },
      markdown: "# Original\n",
      overwrite: false,
      audit: {
        action: "show",
        commandName: "test.seedMarkdownDocument",
        summary: "Seeded original markdown document.",
      },
    });

    const renamed = await writeCanonicalMarkdownDocument({
      vaultRoot,
      operationType: "test_markdown_rename",
      summary: "Rename markdown document",
      target: {
        relativePath: "bank/test/renamed.md",
        previousRelativePath: "bank/test/original.md",
        created: false,
      },
      markdown: "# Renamed\n",
      audit: {
        action: "show",
        commandName: "test.renameMarkdownDocument",
        summary: "Renamed markdown document.",
      },
    });

    await expect(
      fs.readFile(path.join(vaultRoot, "bank/test/original.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      fs.readFile(path.join(vaultRoot, "bank/test/renamed.md"), "utf8"),
    ).resolves.toBe("# Renamed\n");
    expect(renamed.write.changes).toEqual([
      {
        path: "bank/test/renamed.md",
        op: "update",
      },
      {
        path: "bank/test/original.md",
        op: "delete",
      },
    ]);
    expect(renamed.auditPath).toMatch(/^audit\//u);
  });

  it("renames automation markdown files without reporting the surviving path as a create", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...scaffoldAutomationPayload(),
    });
    const renamed = await upsertAutomation({
      vaultRoot,
      automationId: created.record.automationId,
      title: created.record.title,
      slug: "renamed-weekly-check-in",
      instructions: created.record.instructions,
      schedule: created.record.schedule,
      route: created.record.route,
      continuityPolicy: created.record.continuityPolicy,
      status: created.record.status,
      summary: created.record.summary ?? undefined,
      tags: created.record.tags,
      allowSlugRename: true,
    });

    await expect(
      fs.readFile(path.join(vaultRoot, created.record.relativePath), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      fs.readFile(path.join(vaultRoot, renamed.record.relativePath), "utf8"),
    ).resolves.toContain("renamed-weekly-check-in");

    expect(renamed.created).toBe(false);
    expect(renamed.record.relativePath).toBe("bank/automations/renamed-weekly-check-in.md");
    expect(renamed.auditPath).toMatch(/^audit\//u);
  });

  it("returns a real audit shard path for automation upserts", async () => {
    const vaultRoot = await makeVaultRoot();
    const result = await upsertAutomation({
      vaultRoot,
      ...scaffoldAutomationPayload(),
      contextReferences: [
        { entityKind: "workout_format", entityId: "wfmt_01JQ8PWXP5A68SQM1W0GYM41WA" },
      ],
      plannedOccurrenceOffsetMs: 900_000,
    });

    expect(result.auditPath).toMatch(/^audit\//u);
    expect(result.auditPath).not.toBe(result.record.relativePath);

    const storedMarkdown = await fs.readFile(
      path.join(vaultRoot, result.record.relativePath),
      "utf8",
    );
    const parsed = parseFrontmatterDocument(storedMarkdown);

    expect(parsed.attributes.automationId).toBe(result.record.automationId);
    expect(parsed.attributes.slug).toBe(result.record.slug);
    expect(result.record.plannedOccurrenceOffsetMs).toBe(900_000);
    expect(parsed.attributes.plannedOccurrenceOffsetMs).toBe(900_000);
    expect(result.record.contextReferences).toEqual([
      { entityKind: "workout_format", entityId: "wfmt_01JQ8PWXP5A68SQM1W0GYM41WA" },
    ]);
    expect(parsed.attributes.contextReferences).toEqual(result.record.contextReferences);
    expect(parsed.body).toContain(result.record.instructions);
  });

  it("preserves existing automation tags when an upsert omits tags", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        contextReferences: [
          { entityKind: "experiment", entityId: "exp_01JQ8PWXP5A68SQM1W0GYM41WB" },
        ],
        tags: ["sleep", "recovery"],
      }),
    });

    const updated = await upsertAutomation({
      vaultRoot,
      automationId: created.record.automationId,
      title: created.record.title,
      slug: created.record.slug,
      instructions: "Report only the most important sleep trend.",
      schedule: created.record.schedule,
      route: created.record.route,
      continuityPolicy: created.record.continuityPolicy,
      status: created.record.status,
      summary: created.record.summary ?? undefined,
    });

    expect(updated.record.tags).toEqual(["sleep", "recovery"]);
    expect(updated.record.contextReferences).toEqual(created.record.contextReferences);

    const cleared = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      contextReferences: [],
    });
    expect(cleared.record.contextReferences).toEqual([]);
  });

  it("advances the schedule anchor only for timing transitions", async () => {
    const vaultRoot = await makeVaultRoot();
    const createdAt = "2026-07-29T12:00:00.000Z";
    const created = await upsertAutomation({
      vaultRoot,
      now: new Date(createdAt),
      ...createAutomationPayload({
        schedule: { everyMs: 48 * 60 * 60 * 1_000, kind: "every" },
      }),
    });
    expect(created.record.scheduleAnchorAt).toBe(createdAt);

    const wordingEdit = await patchAutomation({
      vaultRoot,
      instructions: "Use refreshed availability without changing cadence.",
      lookup: created.record.automationId,
      now: new Date("2026-07-30T00:00:00.000Z"),
    });
    expect(wordingEdit.record.scheduleAnchorAt).toBe(createdAt);
    expect(wordingEdit.record.updatedAt).toBe("2026-07-30T00:00:00.000Z");

    const scheduleEdit = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      now: new Date("2026-07-30T01:00:00.000Z"),
      schedule: { everyMs: 72 * 60 * 60 * 1_000, kind: "every" },
    });
    expect(scheduleEdit.record.scheduleAnchorAt).toBe(
      "2026-07-30T01:00:00.000Z",
    );

    const paused = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      now: new Date("2026-07-30T02:00:00.000Z"),
      status: "paused",
    });
    expect(paused.record.scheduleAnchorAt).toBe(
      "2026-07-30T01:00:00.000Z",
    );

    const reactivated = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      now: new Date("2026-07-30T03:00:00.000Z"),
      status: "active",
    });
    expect(reactivated.record.scheduleAnchorAt).toBe(
      "2026-07-30T03:00:00.000Z",
    );
    expect(parseFrontmatterDocument(reactivated.record.markdown).attributes)
      .toMatchObject({
        scheduleAnchorAt: "2026-07-30T03:00:00.000Z",
      });
  });

  it.each(["2030-01-16T12:00:00.000Z", "2030-01-14T00:00:00.000Z"])(
    "ends a recurring break at the patch time when resumeAt is %s",
    async (resumeAt) => {
      const vaultRoot = await makeVaultRoot();
      const schedule = { kind: "dailyLocal" as const, localTime: "18:00", timeZone: "UTC" };
      const { record } = await upsertAutomation({
        vaultRoot,
        now: new Date("2030-01-12T12:00:00.000Z"),
        ...createAutomationPayload({ schedule }),
      });
      const target = { lookup: record.automationId, vaultRoot };
      const breakEnd = new Date("2030-01-21T00:00:00.000Z");
      const breakPatch = await patchAutomation({
        ...target,
        expectedUpdatedAt: record.updatedAt,
        now: new Date("2030-01-14T12:00:00.000Z"),
        resumeAt: breakEnd,
      });
      expect(breakPatch.record).toMatchObject({
        schedule,
        scheduleAnchorAt: breakEnd.toISOString(),
        status: "active",
        updatedAt: "2030-01-14T12:00:00.000Z",
      });
      const edited = await patchAutomation({
        ...target,
        expectedUpdatedAt: breakPatch.record.updatedAt,
        now: new Date("2030-01-15T12:00:00.000Z"),
        instructions: "Remind me to open the greenhouse.",
      });
      expect(edited.record.scheduleAnchorAt).toBe(breakEnd.toISOString());
      const now = new Date("2030-01-16T12:00:00.000Z");
      await patchAutomation({
        ...target,
        expectedUpdatedAt: edited.record.updatedAt,
        now,
        resumeAt: new Date(resumeAt),
      });
      await expect(showAutomation({ vaultRoot, automationId: record.automationId }))
        .resolves.toMatchObject({ schedule, scheduleAnchorAt: now.toISOString(), status: "active" });
    },
  );

  it.each([
    { kind: "at", at: "2030-01-21T18:00:00.000Z" },
    { kind: "deviceActivity", after: "2030-01-13T00:00:00.000Z", activityKind: "walk" },
  ] as const)("rejects a break for a $kind automation", async (schedule) => {
    const vaultRoot = await makeVaultRoot();
    const { record } = await upsertAutomation({
      vaultRoot,
      now: new Date("2030-01-12T12:00:00.000Z"),
      ...createAutomationPayload({ schedule }),
    });
    await expect(patchAutomation({
      vaultRoot,
      lookup: record.automationId,
      expectedUpdatedAt: record.updatedAt,
      now: new Date("2030-01-14T12:00:00.000Z"),
      resumeAt: new Date("2030-01-21T00:00:00.000Z"),
    })).rejects.toMatchObject({
      code: "VAULT_INVALID_INPUT",
      message: "resumeAt requires a recurring time schedule.",
    });
    await expect(showAutomation({ vaultRoot, automationId: record.automationId }))
      .resolves.toEqual(record);
  });

  it("commits a migrated schedule and its not-before anchor together without moving audit time", async () => {
    const vaultRoot = await makeVaultRoot();
    const now = new Date("2030-01-15T17:10:00.000Z");
    const firstRun = new Date("2030-01-16T15:37:00.000Z");
    const created = await upsertAutomation({ vaultRoot, now,
      ...createAutomationPayload({ schedule: { kind: "cron", expression: "0 13 * * *" } }) });
    const migrated = await patchAutomation({ vaultRoot, now,
      lookup: created.record.automationId, expectedUpdatedAt: created.record.updatedAt,
      schedule: { kind: "dailyLocal", localTime: "15:37", timeZone: "UTC" },
      scheduleNotBefore: new Date(firstRun.getTime() - 1),
    });
    expect(migrated.record.updatedAt).toBe(now.toISOString());
    expect(migrated.record.scheduleAnchorAt).toBe("2030-01-16T15:36:59.999Z");
    const readback = await showAutomation({ vaultRoot, automationId: migrated.record.automationId });
    expect(readback?.scheduleAnchorAt).toBe(migrated.record.scheduleAnchorAt);
    expect(readback?.schedule).toEqual(migrated.record.schedule);
    const edited = await patchAutomation({ vaultRoot, lookup: migrated.record.automationId,
      now: new Date("2030-01-15T18:00:00.000Z"), schedule: { kind: "dailyLocal", localTime: "18:30" } });
    expect(edited.record.scheduleAnchorAt).toBe("2030-01-15T18:00:00.000Z");
    await expect(patchAutomation({ vaultRoot, lookup: edited.record.automationId,
      expectedUpdatedAt: migrated.record.updatedAt,
      schedule: { kind: "dailyLocal", localTime: "15:37" },
      scheduleNotBefore: firstRun,
    })).rejects.toMatchObject({ code: "VAULT_AUTOMATION_CONFLICT" });
    expect((await showAutomation({ vaultRoot, automationId: edited.record.automationId }))?.schedule)
      .toEqual(edited.record.schedule);
  });

  it("preserves an explicit recurring timezone across a partial schedule patch", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        schedule: {
          kind: "dailyLocal",
          localTime: "21:00",
          timeZone: "America/Chicago",
        },
      }),
    });

    const patched = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      schedule: { kind: "dailyLocal", localTime: "22:00" },
    });
    expect(patched.record.schedule).toEqual({
      kind: "dailyLocal",
      localTime: "22:00",
      timeZone: "America/Chicago",
    });

    const changedKind = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      schedule: { kind: "cron", expression: "0 23 * * *" },
    });
    expect(changedKind.record.schedule).toEqual({
      kind: "cron",
      expression: "0 23 * * *",
      timeZone: "America/Chicago",
    });

    const changedZone = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      schedule: {
        kind: "cron",
        expression: "0 23 * * *",
        timeZone: "America/Denver",
      },
    });
    expect(changedZone.record.schedule).toEqual({
      kind: "cron",
      expression: "0 23 * * *",
      timeZone: "America/Denver",
    });

    const vaultRelative = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        slug: "vault-relative-check-in",
        schedule: { kind: "dailyLocal", localTime: "08:00" },
        title: "Vault relative check-in",
      }),
    });
    expect(vaultRelative.record.schedule).toEqual({
      kind: "dailyLocal",
      localTime: "08:00",
    });
  });

  it("round-trips activeUntil and archives only the current elapsed definition", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      now: new Date("2026-07-01T00:00:00.000Z"),
      ...createAutomationPayload({
        activeUntil: "2026-07-10T00:00:00.000Z",
      }),
    });

    expect(created.record.activeUntil).toBe("2026-07-10T00:00:00.000Z");
    const extended = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      activeUntil: "2026-07-12T00:00:00.000Z",
      now: new Date("2026-07-02T00:00:00.000Z"),
    });
    const stale = await archiveAutomationIfActiveUntilElapsed({
      vaultRoot,
      lookup: created.record.automationId,
      expectedUpdatedAt: created.record.updatedAt,
      now: new Date("2026-07-12T00:00:00.000Z"),
    });
    expect(stale.archived).toBe(false);
    expect(stale.record.activeUntil).toBe("2026-07-12T00:00:00.000Z");
    expect(stale.record.status).toBe("active");

    const archived = await archiveAutomationIfActiveUntilElapsed({
      vaultRoot,
      lookup: created.record.automationId,
      expectedUpdatedAt: extended.record.updatedAt,
      now: new Date("2026-07-12T00:00:00.000Z"),
    });
    expect(archived.archived).toBe(true);
    expect(archived.record.status).toBe("archived");
    expect(archived.record.activeUntil).toBe("2026-07-12T00:00:00.000Z");

    const repeated = await archiveAutomationIfActiveUntilElapsed({
      vaultRoot,
      lookup: created.record.automationId,
      now: new Date("2026-07-13T00:00:00.000Z"),
    });
    expect(repeated.archived).toBe(false);
    expect(repeated.record.status).toBe("archived");

    await expect(archiveAutomationIfActiveUntilElapsed({
      vaultRoot,
      lookup: created.record.automationId,
      now: new Date(Number.NaN),
    })).rejects.toThrow(/now must be a valid Date/u);

    const boundedOneShot = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        activeUntil: "2026-07-09T00:00:01.000Z",
        schedule: {
          kind: "at",
          at: "2026-07-09T00:00:00.000Z",
        },
      }),
    });
    expect(boundedOneShot.record.activeUntil).toBe("2026-07-09T00:00:01.000Z");
    await expect(upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        activeUntil: "2026-07-09T00:00:00.000Z",
        schedule: {
          kind: "at",
          at: "2026-07-09T00:00:00.000Z",
        },
      }),
    })).rejects.toThrow(/activeUntil must be after schedule\.at/u);
  });

  it("rejects an automation patch after its observed definition changes", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      now: new Date("2026-07-30T00:00:00.000Z"),
      ...createAutomationPayload(),
    });
    const updated = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      instructions: "Use the current reminder wording.",
      now: new Date("2026-07-30T00:01:00.000Z"),
    });

    await expect(patchAutomation({
      vaultRoot,
      expectedUpdatedAt: created.record.updatedAt,
      instructions: "Replace the reminder wording.",
      lookup: created.record.automationId,
    })).rejects.toMatchObject({
      code: "VAULT_AUTOMATION_CONFLICT",
    });
    await expect(showAutomation({
      automationId: created.record.automationId,
      vaultRoot,
    })).resolves.toMatchObject({
      instructions: updated.record.instructions,
      updatedAt: updated.record.updatedAt,
    });
  });

  it("keeps create-only automation upserts atomic and leaves an existing record unchanged", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      now: new Date("2031-02-14T12:00:00.000Z"),
      ...createAutomationPayload({
        slug: "create-only-reminder",
        status: "paused",
      }),
    });

    await expect(upsertAutomation({
      vaultRoot,
      createOnly: true,
      now: new Date("2031-02-14T12:01:00.000Z"),
      ...createAutomationPayload({
        slug: "create-only-reminder",
        status: "active",
        title: "Replacement reminder",
      }),
    })).rejects.toMatchObject({ code: "VAULT_AUTOMATION_CONFLICT" });

    await expect(showAutomation({
      slug: "create-only-reminder",
      vaultRoot,
    })).resolves.toEqual(created.record);
  });

  it("uses generated ids for create-only automation paths so titles can repeat", async () => {
    const vaultRoot = await makeVaultRoot();
    const archived = await upsertAutomation({
      vaultRoot,
      now: new Date("2031-02-14T12:00:00.000Z"),
      ...createAutomationPayload({
        slug: "mobility-reminder",
        status: "archived",
        title: "Mobility reminder",
      }),
    });
    const {
      slug: _firstSlug,
      ...firstPayload
    } = createAutomationPayload({
      status: "active",
      title: "Mobility reminder",
    });
    const first = await upsertAutomation({
      vaultRoot,
      createOnly: true,
      now: new Date("2031-02-15T12:00:00.000Z"),
      ...firstPayload,
    });
    const {
      slug: _secondSlug,
      ...secondPayload
    } = createAutomationPayload({
      status: "active",
      title: "Mobility reminder",
    });
    const second = await upsertAutomation({
      vaultRoot,
      createOnly: true,
      now: new Date("2031-02-15T12:01:00.000Z"),
      ...secondPayload,
    });

    expect(first.record.automationId).not.toBe(second.record.automationId);
    expect(first.record.slug).toBe(
      first.record.automationId.toLowerCase().replace("_", "-"),
    );
    expect(second.record.slug).toBe(
      second.record.automationId.toLowerCase().replace("_", "-"),
    );
    expect(first.record.relativePath).toBe(
      `bank/automations/${first.record.slug}.md`,
    );
    expect(second.record.relativePath).toBe(
      `bank/automations/${second.record.slug}.md`,
    );
    await expect(showAutomation({
      automationId: archived.record.automationId,
      vaultRoot,
    })).resolves.toEqual(archived.record);
  });

  it("allows first support-series assignment but preserves ownership thereafter", async () => {
    const vaultRoot = await makeVaultRoot();
    const supportSeriesTag = buildAutomationSupportSeriesTag("experiment:exp_sleep");
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({ tags: ["assistant"] }),
    });
    const assigned = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      tags: ["assistant", supportSeriesTag],
    });
    expect(assigned.record.tags).toContain(supportSeriesTag);

    await expect(patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      tags: ["assistant"],
    })).rejects.toThrow(/support series ownership cannot be removed or replaced/u);
    await expect(patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      tags: ["assistant", buildAutomationSupportSeriesTag("experiment:exp_other")],
    })).rejects.toThrow(/support series ownership cannot be removed or replaced/u);
  });

  it("rejects a forged reconcile-owned archive marker", async () => {
    const vaultRoot = await makeVaultRoot();

    await expect(upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        tags: [AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG],
      }),
    })).rejects.toThrow(/reserved for internal reconciliation/u);
  });

  it("reconciles every support-series member beyond 200 and is idempotent", async () => {
    const vaultRoot = await makeVaultRoot();
    const automationsDirectory = path.join(vaultRoot, "bank", "automations");
    await fs.mkdir(automationsDirectory, { recursive: true });
    const keptAutomationId = "automation_support_000";
    const currentTag = buildAutomationSupportSeriesTag("experiment:exp_current");
    const deletedTag = buildAutomationSupportSeriesTag("experiment:exp_deleted");
    await Promise.all(
      Array.from({ length: 205 }, async (_, index) => {
        const suffix = String(index).padStart(3, "0");
        const slug = `support-${suffix}`;
        const markdown = buildAutomationMarkdownPreview(createAutomationPayload({
          automationId: `automation_support_${suffix}`,
          slug,
          title: `Support ${suffix}`,
          tags: [index < 201 ? currentTag : deletedTag],
        }));
        await fs.writeFile(path.join(automationsDirectory, `${slug}.md`), markdown, "utf8");
      }),
    );

    let readChecks = 0;
    const yieldedDuringRead = await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment:",
      desiredSeries: [{
        supportSeriesTag: currentTag,
        desiredAutomationIds: [keptAutomationId],
      }],
      now: new Date("2026-07-13T00:00:00.000Z"),
      shouldYield: () => {
        readChecks += 1;
        return readChecks >= 25;
      },
    });
    expect(yieldedDuringRead).toMatchObject({
      archivedCount: 0,
      matchedCount: 0,
      unchangedCount: 0,
      yielded: true,
    });
    expect(existsSync(path.join(vaultRoot, ".runtime", "operations"))).toBe(false);

    const yielded = await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment:",
      desiredSeries: [{
        supportSeriesTag: currentTag,
        desiredAutomationIds: [keptAutomationId],
      }],
      now: new Date("2026-07-14T00:00:00.000Z"),
      shouldYield: () => {
        const operationsRoot = path.join(vaultRoot, ".runtime", "operations");
        if (!existsSync(operationsRoot)) {
          return false;
        }
        return readdirSync(operationsRoot, { withFileTypes: true }).some((entry) => {
          if (!entry.isDirectory()) {
            return false;
          }
          const payloadRoot = path.join(operationsRoot, entry.name, "payloads");
          return existsSync(payloadRoot) && readdirSync(payloadRoot).length > 0;
        });
      },
    });
    expect(yielded).toEqual({
      archivedCount: 0,
      auditPath: null,
      matchedCount: 0,
      missingDesiredAutomationIds: [],
      unchangedCount: 0,
      yielded: true,
    });
    const unchangedAfterYield = await listAutomations({ vaultRoot });
    expect(unchangedAfterYield.items.every((record) => record.status === "active")).toBe(true);
    expect(unchangedAfterYield.items.some((record) =>
      record.tags.includes(AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG)
    )).toBe(false);

    const reconciled = await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment:",
      desiredSeries: [{
        supportSeriesTag: currentTag,
        desiredAutomationIds: [keptAutomationId],
      }],
      now: new Date("2026-07-15T00:00:00.000Z"),
    });
    expect(reconciled).toMatchObject({
      archivedCount: 204,
      matchedCount: 205,
      missingDesiredAutomationIds: [],
      unchangedCount: 1,
    });
    expect(reconciled.auditPath).toMatch(/^audit\//u);

    const records = await listAutomations({ vaultRoot });
    expect(records.count).toBe(205);
    expect(records.items.filter((record) => record.status === "active")).toHaveLength(1);
    expect(records.items.find((record) => record.automationId === keptAutomationId)?.status)
      .toBe("active");

    const repeated = await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment:",
      desiredSeries: [{
        supportSeriesTag: currentTag,
        desiredAutomationIds: [keptAutomationId],
      }],
      now: new Date("2026-07-16T00:00:00.000Z"),
    });
    expect(repeated).toEqual({
      archivedCount: 0,
      auditPath: null,
      matchedCount: 205,
      missingDesiredAutomationIds: [],
      unchangedCount: 205,
    });

    await expect(reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment:",
      desiredSeries: [
        {
          supportSeriesTag: currentTag,
          desiredAutomationIds: [keptAutomationId],
        },
        {
          supportSeriesTag: deletedTag,
          desiredAutomationIds: [keptAutomationId],
        },
      ],
    })).rejects.toThrow(/cannot be desired by multiple support series/u);
  });

  it("marks only active records archived by support reconciliation and is idempotent", async () => {
    const vaultRoot = await makeVaultRoot();
    const supportSeriesTag = buildAutomationSupportSeriesTag(
      "experiment-lifecycle:exp_reactivation",
    );
    const active = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        automationId: "automation_01JRACT1VAT10N000000000001",
        slug: "reconcile-active",
        tags: [supportSeriesTag],
      }),
    });
    const paused = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        automationId: "automation_01JRACT1VAT10N000000000002",
        slug: "reconcile-paused",
        status: "paused",
        tags: [supportSeriesTag],
      }),
    });

    const reconciled = await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment-lifecycle:",
      desiredSeries: [],
      now: new Date("2026-07-15T00:00:00.000Z"),
    });
    expect(reconciled.archivedCount).toBe(1);
    expect((await readAutomation({
      automationId: active.record.automationId,
      vaultRoot,
    })).tags).toContain(AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG);
    expect(await readAutomation({
      automationId: paused.record.automationId,
      vaultRoot,
    })).toMatchObject({
      status: "paused",
      tags: [supportSeriesTag],
    });

    const repeated = await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment-lifecycle:",
      desiredSeries: [],
      now: new Date("2026-07-16T00:00:00.000Z"),
    });
    expect(repeated.archivedCount).toBe(0);
    const archivedAgain = await readAutomation({
      automationId: active.record.automationId,
      vaultRoot,
    });
    expect(archivedAgain.tags.filter(
      (tag) => tag === AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
    )).toHaveLength(1);

    const reactivated = await patchAutomation({
      vaultRoot,
      lookup: active.record.automationId,
      status: "active",
      now: new Date("2026-07-17T00:00:00.000Z"),
    });
    expect(reactivated.record.tags).not.toContain(
      AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
    );

    const consumed = await patchAutomation({
      vaultRoot,
      lookup: active.record.automationId,
      status: "archived",
      now: new Date("2026-07-18T00:00:00.000Z"),
    });
    expect(consumed.record.tags).not.toContain(
      AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
    );
  });

  it("retires reconciliation reactivation authority when the user archives an already archived record", async () => {
    const vaultRoot = await makeVaultRoot();
    const supportSeriesTag = buildAutomationSupportSeriesTag(
      "experiment-lifecycle:exp_explicit_archive",
    );
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        automationId: "automation_01K00000000000000000000003",
        slug: "reconcile-explicit-archive",
        tags: [supportSeriesTag],
      }),
    });

    await reconcileAutomationSupportSeriesNamespace({
      vaultRoot,
      seriesIdPrefix: "experiment-lifecycle:",
      desiredSeries: [],
      now: new Date("2026-07-15T00:00:00.000Z"),
    });
    expect((await readAutomation({
      automationId: created.record.automationId,
      vaultRoot,
    })).tags).toContain(AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG);

    const explicitlyArchived = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      status: "archived",
      now: new Date("2026-07-16T00:00:00.000Z"),
    });
    expect(explicitlyArchived.record.tags).not.toContain(
      AUTOMATION_SUPPORT_SERIES_RECONCILED_ARCHIVE_TAG,
    );
  });

  it("reserves route-unavailable pause authority to pauseAutomationForUnavailableRoute and revokes it on explicit member pause", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        automationId: "automation_01K00000000000000000000004",
        slug: "route-unavailable-pause-test",
        tags: ["assistant", "scheduled"],
      }),
    });

    await expect(patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      status: "paused",
      tags: [...created.record.tags, AUTOMATION_MANAGED_ROUTE_UNAVAILABLE_PAUSE_TAG],
    })).rejects.toThrow("reserved for internal reconciliation");

    await expect(pauseAutomationForUnavailableRoute({
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      lookup: created.record.automationId,
      vaultRoot,
    })).resolves.toBeNull();

    const hostPaused = await pauseAutomationForUnavailableRoute({
      expectedUpdatedAt: created.record.updatedAt,
      lookup: created.record.automationId,
      now: new Date("2026-07-15T00:00:00.000Z"),
      vaultRoot,
    });
    expect(hostPaused?.status).toBe("paused");
    expect(hostPaused?.tags).toContain(AUTOMATION_MANAGED_ROUTE_UNAVAILABLE_PAUSE_TAG);

    const explicitlyPaused = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      status: "paused",
      now: new Date("2026-07-16T00:00:00.000Z"),
    });
    expect(explicitlyPaused.record.status).toBe("paused");
    expect(explicitlyPaused.record.tags).not.toContain(
      AUTOMATION_MANAGED_ROUTE_UNAVAILABLE_PAUSE_TAG,
    );

    await expect(pauseAutomationForUnavailableRoute({
      expectedUpdatedAt: explicitlyPaused.record.updatedAt,
      lookup: created.record.automationId,
      vaultRoot,
    })).resolves.toBeNull();
  });

  it("patches one automation field while preserving omitted fields", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        continuityPolicy: "fresh",
        instructions: "Check sleep trend.",
        summary: "Sleep prompt.",
        tags: ["sleep", "scheduled"],
      }),
    });

    const patched = await patchAutomation({
      vaultRoot,
      lookup: created.record.slug,
      continuityPolicy: "preserve",
    });

    expect(patched.created).toBe(false);
    expect(patched.record.automationId).toBe(created.record.automationId);
    expect(patched.record.continuityPolicy).toBe("preserve");
    expect(patched.record.title).toBe(created.record.title);
    expect(patched.record.instructions).toBe(created.record.instructions);
    expect(patched.record.schedule).toEqual(created.record.schedule);
    expect(patched.record.route).toEqual(created.record.route);
    expect(patched.record.summary).toBe(created.record.summary);
    expect(patched.record.tags).toEqual(created.record.tags);
  });

  it("advances only the device activity cursor and refuses stale matcher expectations", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        assistantTargetOverride: {
          reasoningEffort: "low",
        },
        continuityPolicy: "preserve",
        instructions: "Ask about walks.",
        schedule: {
          kind: "deviceActivity",
          after: "2026-06-07T11:00:00.000Z",
          activityKind: "walk",
          source: "whoop",
        },
        tags: ["device"],
      }),
    });

    const advanced = await advanceAutomationDeviceActivityCursor({
      vaultRoot,
      lookup: created.record.automationId,
      after: "2026-06-07T12:00:00.000Z",
      afterOccurredAt: "2026-06-07T11:30:00.000Z",
      afterEntityId: "evt_walk",
      expectedActivityKind: "walk",
      expectedContinuityPolicy: created.record.continuityPolicy,
      expectedInstructions: created.record.instructions,
      expectedRoute: created.record.route,
      expectedSource: "whoop",
      now: new Date("2026-06-07T12:01:00.000Z"),
    });

    expect(advanced.advanced).toBe(true);
    expect(advanced.record.schedule).toEqual({
      kind: "deviceActivity",
      after: "2026-06-07T12:00:00.000Z",
      afterOccurredAt: "2026-06-07T11:30:00.000Z",
      afterEntityId: "evt_walk",
      activityKind: "walk",
      source: "whoop",
    });
    expect(advanced.record.instructions).toBe(created.record.instructions);
    expect(advanced.record.assistantTargetOverride).toEqual({
      reasoningEffort: "low",
    });
    expect(advanced.record.tags).toEqual(["device"]);

    const stale = await advanceAutomationDeviceActivityCursor({
      vaultRoot,
      lookup: created.record.automationId,
      after: "2026-06-07T11:30:00.000Z",
      afterOccurredAt: "2026-06-07T11:15:00.000Z",
      afterEntityId: "evt_older",
      expectedActivityKind: "walk",
      expectedContinuityPolicy: created.record.continuityPolicy,
      expectedInstructions: created.record.instructions,
      expectedRoute: created.record.route,
      expectedSource: "whoop",
      now: new Date("2026-06-07T12:01:30.000Z"),
    });

    expect(stale.advanced).toBe(false);
    expect(stale.record.schedule).toEqual(advanced.record.schedule);

    const targetEdited = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      assistantTargetOverride: {
        reasoningEffort: "high",
      },
      now: new Date("2026-06-07T12:01:45.000Z"),
    });

    const targetAdvanced = await advanceAutomationDeviceActivityCursor({
      vaultRoot,
      lookup: created.record.automationId,
      after: "2026-06-07T12:30:00.000Z",
      afterOccurredAt: "2026-06-07T12:15:00.000Z",
      afterEntityId: "evt_target_edit",
      expectedActivityKind: "walk",
      expectedContinuityPolicy: created.record.continuityPolicy,
      expectedInstructions: created.record.instructions,
      expectedRoute: created.record.route,
      expectedSource: "whoop",
      now: new Date("2026-06-07T12:02:00.000Z"),
    });

    expect(targetAdvanced.advanced).toBe(true);
    expect(targetAdvanced.record.assistantTargetOverride).toEqual(
      targetEdited.record.assistantTargetOverride,
    );
    expect(targetAdvanced.record.schedule).toEqual({
      kind: "deviceActivity",
      after: "2026-06-07T12:30:00.000Z",
      afterOccurredAt: "2026-06-07T12:15:00.000Z",
      afterEntityId: "evt_target_edit",
      activityKind: "walk",
      source: "whoop",
    });

    const retargeted = await patchAutomation({
      vaultRoot,
      lookup: created.record.automationId,
      schedule: {
        kind: "deviceActivity",
        after: "2026-06-07T12:00:00.000Z",
        afterOccurredAt: "2026-06-07T11:30:00.000Z",
        afterEntityId: "evt_walk",
        activityKind: "run",
        source: "whoop",
      },
      now: new Date("2026-06-07T12:02:00.000Z"),
    });

    const skipped = await advanceAutomationDeviceActivityCursor({
      vaultRoot,
      lookup: created.record.automationId,
      after: "2026-06-07T13:00:00.000Z",
      afterOccurredAt: "2026-06-07T12:30:00.000Z",
      afterEntityId: "evt_run",
      expectedActivityKind: "walk",
      expectedContinuityPolicy: created.record.continuityPolicy,
      expectedInstructions: created.record.instructions,
      expectedRoute: created.record.route,
      expectedSource: "whoop",
      now: new Date("2026-06-07T12:03:00.000Z"),
    });

    expect(skipped.advanced).toBe(false);
    expect(skipped.record.schedule).toEqual(retargeted.record.schedule);
  });

  it("rejects partial device activity cursor shapes", async () => {
    const vaultRoot = await makeVaultRoot();

    await expect(
      upsertAutomation({
        vaultRoot,
        ...createAutomationPayload({
          schedule: {
            kind: "deviceActivity",
            after: "2026-06-07T11:00:00.000Z",
            afterOccurredAt: "2026-06-07T10:30:00.000Z",
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: "VAULT_INVALID_INPUT",
    });
  });

  it("clears automation summary when null is provided explicitly", async () => {
    const vaultRoot = await makeVaultRoot();
    const created = await upsertAutomation({
      vaultRoot,
      ...createAutomationPayload({
        summary: "Sleep prompt.",
      }),
    });

    const clearedByUpsert = await upsertAutomation({
      vaultRoot,
      automationId: created.record.automationId,
      title: created.record.title,
      slug: created.record.slug,
      instructions: created.record.instructions,
      schedule: created.record.schedule,
      route: created.record.route,
      continuityPolicy: created.record.continuityPolicy,
      status: created.record.status,
      summary: null,
      tags: created.record.tags,
    });
    expect(clearedByUpsert.record.summary).toBeNull();

    const restored = await patchAutomation({
      vaultRoot,
      lookup: created.record.slug,
      summary: "Restored summary.",
    });
    expect(restored.record.summary).toBe("Restored summary.");

    const clearedByPatch = await patchAutomation({
      vaultRoot,
      lookup: created.record.slug,
      summary: null,
    });
    expect(clearedByPatch.record.summary).toBeNull();
  });

  it("lists automations with status/text filters and limit", async () => {
    const vaultRoot = await makeVaultRoot();
    const now = new Date("2026-04-08T00:00:00.000Z");

    await upsertAutomation({
      vaultRoot,
      automationId: "automation_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      now,
      ...createAutomationPayload({
        title: "Sleep Check In",
        slug: "sleep-check-in",
        summary: "Weekly sleep digest.",
        status: "active",
        instructions: "Report the sleep recovery highlights.",
        tags: ["sleep", "recovery"],
      }),
    });

    await upsertAutomation({
      vaultRoot,
      automationId: "automation_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      now,
      ...createAutomationPayload({
        title: "Project Handoff",
        slug: "project-handoff",
        summary: "Paused handoff tracker.",
        status: "paused",
        instructions: "Track project handoff blockers.",
        tags: ["project", "handoff"],
      }),
    });

    await upsertAutomation({
      vaultRoot,
      automationId: "automation_01ARZ3NDEKTSV4RRFFQ69G5FAX",
      now,
      ...createAutomationPayload({
        title: "Archive Sweep",
        slug: "archive-sweep",
        summary: "Legacy cleanup.",
        status: "archived",
        instructions: "Retire stale automation notes.",
        tags: ["cleanup"],
      }),
    });

    const statusMatches = await listAutomations({
      vaultRoot,
      status: ["archived", "paused"],
      limit: 1,
    });

    expect(statusMatches.count).toBe(2);
    expect(statusMatches.items).toHaveLength(1);
    expect(statusMatches.items[0].automationId).toBe("automation_01ARZ3NDEKTSV4RRFFQ69G5FAX");

    const textMatches = await listAutomations({
      vaultRoot,
      status: "paused",
      text: "HANDOFF",
    });

    expect(textMatches.count).toBe(1);
    expect(textMatches.items.map((record) => record.automationId)).toEqual([
      "automation_01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ]);

    const promptMatches = await listAutomations({
      vaultRoot,
      text: "recovery",
    });

    expect(promptMatches.count).toBe(1);
    expect(promptMatches.items[0].automationId).toBe("automation_01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });

  it("reads automations by id, shows them by slug, and rejects conflicting selectors", async () => {
    const vaultRoot = await makeVaultRoot();
    const now = new Date("2026-04-08T00:00:00.000Z");
    const active = await upsertAutomation({
      vaultRoot,
      automationId: "automation_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      now,
      ...createAutomationPayload({
        title: "Sleep Check In",
        slug: "sleep-check-in",
        summary: "Weekly sleep digest.",
        status: "active",
        instructions: "Report the sleep recovery highlights.",
        tags: ["sleep", "recovery"],
      }),
    });

    const paused = await upsertAutomation({
      vaultRoot,
      automationId: "automation_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      now,
      ...createAutomationPayload({
        title: "Project Handoff",
        slug: "project-handoff",
        summary: "Paused handoff tracker.",
        status: "paused",
        instructions: "Track project handoff blockers.",
        tags: ["project", "handoff"],
      }),
    });

    const readById = await readAutomation({
      vaultRoot,
      automationId: active.record.automationId,
    });

    expect(readById.slug).toBe("sleep-check-in");
    expect(readById.instructions).toBe("Report the sleep recovery highlights.");

    const shownBySlug = await showAutomation({
      vaultRoot,
      slug: paused.record.slug,
    });

    expect(shownBySlug?.automationId).toBe(paused.record.automationId);

    await expect(
      showAutomation({
        vaultRoot,
        automationId: active.record.automationId,
        slug: paused.record.slug,
      }),
    ).rejects.toMatchObject({
      code: "VAULT_AUTOMATION_CONFLICT",
      message: "Automation id and slug resolve to different records.",
    });
  });

  it("normalizes automation preview markdown and round-trips stored markdown", async () => {
    const vaultRoot = await makeVaultRoot();
    const previewInput = createAutomationPayload({
      automationId: "automation_01ARZ3NDEKTSV4RRFFQ69G5FAZ",
      slug: undefined,
      title: "  Nightly Digest  ",
      summary: "  Trimmed summary  ",
      status: "paused",
      continuityPolicy: "fresh",
      instructions: "Draft a nightly digest.  \n",
      tags: ["nightly", "nightly", "assistant"],
    });

    const previewMarkdown = buildAutomationMarkdownPreview(previewInput);
    const previewDocument = parseFrontmatterDocument(previewMarkdown);
    const previewRelativePath = `bank/automations/${previewDocument.attributes.slug}.md`;

    await fs.mkdir(path.join(vaultRoot, "bank/automations"), { recursive: true });
    await fs.writeFile(path.join(vaultRoot, previewRelativePath), previewMarkdown, "utf8");

    expect(previewDocument.attributes.slug).toBe("nightly-digest");
    expect(previewDocument.attributes.summary).toBe("Trimmed summary");
    expect(previewDocument.attributes.tags).toEqual(["nightly", "assistant"]);
    expect(previewDocument.body).toBe("Draft a nightly digest.");

    const readMarkdown = await readAutomationMarkdown(vaultRoot, previewInput.automationId!);
    expect(readMarkdown).toBe(previewMarkdown);

    const readRecord = await readAutomation({
      vaultRoot,
      automationId: previewInput.automationId!,
    });

    expect(readRecord.relativePath).toBe(previewRelativePath);
    expect(readRecord.instructions).toBe("Draft a nightly digest.");
    expect(readRecord.status).toBe("paused");
    expect(readRecord.summary).toBe("Trimmed summary");
    expect(readRecord.tags).toEqual(["nightly", "assistant"]);
  });
});


it("reads retired stored Sol overrides as 6.2 Sol but rejects explicit writes", async () => {
  const vaultRoot = await makeVaultRoot();
  const created = await upsertAutomation({ vaultRoot, ...createAutomationPayload({
    assistantTargetOverride: { model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
  }) });
  const file = path.join(vaultRoot, created.record.relativePath);
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("gpt-6.2-sol", "gpt-5.6-sol"));
  const read = await readAutomation({ vaultRoot, automationId: created.record.automationId });
  expect(read.assistantTargetOverride).toEqual({ model: "gpt-6.2-sol", reasoningEffort: "xhigh" });
  expect(await fs.readFile(file, "utf8")).toContain("gpt-5.6-sol");
  const edited = await patchAutomation({ vaultRoot, lookup: created.record.automationId, title: "Renamed reminder" });
  expect(edited.record.assistantTargetOverride).toEqual(read.assistantTargetOverride);
  expect(await fs.readFile(file, "utf8")).not.toContain("gpt-5.6-sol");
  await expect(patchAutomation({ vaultRoot, lookup: created.record.automationId,
    assistantTargetOverride: { model: "gpt-5.6-sol" },
  })).rejects.toThrow("retired");
  await expect(upsertAutomation({ vaultRoot, ...createAutomationPayload({
    assistantTargetOverride: { model: "gpt-5.6-sol" },
  }) })).rejects.toThrow("retired");
});

describe("ordinary automation input slots", () => {
  const acceptedInputIds = ["ain_synthetic_first"];
  const payload = () => {
    const { slug: _slug, ...fields } = createAutomationPayload();
    return fields;
  };

  it("rejects an empty accepted scope without claiming or writing anything", async () => {
    const vaultRoot = await makeVaultRoot();
    const claimedAutomationIds = new Set<string>();
    await expect(createAutomationForInputs({ ...payload(), vaultRoot, acceptedInputIds: [], claimedAutomationIds }))
      .rejects.toMatchObject({ code: "VAULT_INVALID_INPUT" });
    expect(claimedAutomationIds.size).toBe(0);
    expect((await listAutomations({ vaultRoot })).items).toEqual([]);
  });

  it("claims nothing after a failed write and reuses the first slot after correction", async () => {
    const vaultRoot = await makeVaultRoot();
    const claimedAutomationIds = new Set<string>();
    const input = { ...payload(), vaultRoot, acceptedInputIds, claimedAutomationIds };
    const failure = new Error("Synthetic canonical publication rejection.");
    await expect(withHostedCanonicalWritePort({ persistCanonicalWrite: async () => { throw failure; } },
      () => createAutomationForInputs(input))).rejects.toBe(failure);
    expect(claimedAutomationIds.size).toBe(0);
    expect((await listAutomations({ vaultRoot })).items).toEqual([]);
    const saved = await createAutomationForInputs(input);
    expect(saved.created).toBe(true);
    expect([...claimedAutomationIds]).toEqual([saved.record.automationId]);
    expect(await createAutomationForInputs({ ...input, claimedAutomationIds: new Set() }))
      .toMatchObject({ created: false, record: saved.record });
  });

  it("cannot prevent another record when the scope omits the owning input", async () => {
    const vaultRoot = await makeVaultRoot();
    const first = await createAutomationForInputs({ ...payload(), vaultRoot, acceptedInputIds, claimedAutomationIds: new Set() });
    const second = await createAutomationForInputs({ ...payload(), vaultRoot, acceptedInputIds: ["ain_synthetic_other"], claimedAutomationIds: new Set() });
    expect(second.created).toBe(true);
    expect(second.record.automationId).not.toBe(first.record.automationId);
    expect((await listAutomations({ vaultRoot })).items).toHaveLength(2);
  });

  it("writes an id accepted by normalizeId and the existing frontmatter schema", async () => {
    const vaultRoot = await makeVaultRoot();
    const { record } = await createAutomationForInputs({ ...payload(), vaultRoot, acceptedInputIds, claimedAutomationIds: new Set() });
    expect(normalizeId(record.automationId, "automationId", "automation")).toBe(record.automationId);
    const document = parseFrontmatterDocument(await fs.readFile(path.join(vaultRoot, record.relativePath), "utf8"));
    expect(automationFrontmatterSchema.safeParse(document.attributes).success).toBe(true);
    expect(document.attributes).not.toHaveProperty("acceptedInputIds");
    expect(document.attributes).not.toHaveProperty("claimedAutomationIds");
  });

  it("serializes concurrent saves sharing a claimed set into distinct records", async () => {
    const vaultRoot = await makeVaultRoot();
    const claimedAutomationIds = new Set<string>();
    const input = { ...payload(), vaultRoot, acceptedInputIds, claimedAutomationIds };
    const saved = await Promise.all([createAutomationForInputs(input), createAutomationForInputs(input)]);
    expect(saved.every(result => result.created)).toBe(true);
    expect(new Set(saved.map(result => result.record.automationId)).size).toBe(2);
    expect(claimedAutomationIds.size).toBe(2);
    expect((await listAutomations({ vaultRoot })).items).toHaveLength(2);
  });
});

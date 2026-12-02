import { createRegistryLinks, linksFromIds, linkTargetIds } from "../registry/links.ts";
import {
  commonsGoalRefSchema,
  extractHealthEntityRegistryLinks,
  goalRegistryEntityDefinition,
  goalUpsertPatchPayloadSchema,
  type CommonsGoalRef,
  type GoalFrontmatter,
} from "@murphai/contracts";

import { VaultError } from "../errors.ts";
import { generateRecordId } from "../ids.ts";
import { defaultTimeZone, toLocalDayKey } from "../time.ts";
import { loadVault } from "../vault.ts";
import {
  canonicalLogicalResource,
  withCanonicalResourceLocks,
} from "../operations/index.ts";
import { createMarkdownRegistryApi } from "../registry/api.ts";

import {
  GOAL_DOC_TYPE,
  GOAL_HORIZONS,
  GOALS_DIRECTORY,
  GOAL_SCHEMA_VERSION,
  GOAL_STATUSES,
} from "./types.ts";
import {
  buildMarkdownBody,
  detailList,
  frontmatterLinkObjects,
  listSection,
  normalizeDateOnly,
  normalizeDomainList,
  normalizePriority,
  normalizeRecordIdList,
  normalizeSelectorSlug,
  normalizeUpsertSelectorSlug,
  optionalDateOnly,
  optionalEnum,
  resolveOptionalUpsertValue,
  resolveRequiredUpsertValue,
  requireMatchingDocType,
  requireObject,
  requireString,
  section,
  stripUndefined,
  normalizeId,
} from "./shared.ts";

import type { FrontmatterObject } from "../types.ts";
import type {
  GoalEntity,
  GoalLink,
  GoalLinkType,
  GoalMetricTarget,
  GoalStoredDocument,
  GoalWindow,
  ReadGoalInput,
  UpsertGoalInput,
  UpsertGoalResult,
} from "./types.ts";

function normalizeGoalWindow(value: unknown, fieldName: string): GoalWindow {
  const candidate = requireObject(value, fieldName);
  const startAt = normalizeDateOnly(candidate.startAt as string, `${fieldName}.startAt`);
  const targetAt = optionalDateOnly(candidate.targetAt as string | undefined, `${fieldName}.targetAt`);

  if (targetAt && targetAt < startAt) {
    throw new VaultError("VAULT_INVALID_INPUT", `${fieldName}.targetAt must be on or after startAt.`);
  }

  return stripUndefined({
    startAt,
    targetAt,
  });
}

function normalizeGoalMetricTargets(value: unknown, fieldName: string): GoalMetricTarget[] {
  const result = goalUpsertPatchPayloadSchema.safeParse({ metricTargets: value });

  if (!result.success || result.data.metricTargets === undefined) {
    throw new VaultError("VAULT_INVALID_INPUT", `${fieldName} must contain valid metric target objects.`);
  }

  return result.data.metricTargets;
}

function normalizeCommonsGoalRef(value: unknown): CommonsGoalRef {
  const result = commonsGoalRefSchema.safeParse(value);

  if (!result.success) {
    throw new VaultError(
      "VAULT_INVALID_INPUT",
      "commonsGoalRef must be a valid Health Commons goal reference.",
    );
  }

  return result.data;
}

function parseGoalFrontmatter(attributes: FrontmatterObject): GoalFrontmatter {
  const schema = goalRegistryEntityDefinition.registry.frontmatterSchema;

  if (!schema) {
    throw new Error("Goal registry definition is missing a frontmatter schema.");
  }

  const result = schema.safeParse(attributes);

  if (!result.success) {
    throw new VaultError("VAULT_INVALID_GOAL", "Goal registry document has an unexpected shape.");
  }

  return result.data as GoalFrontmatter;
}

const goalLinks = createRegistryLinks(["parent_goal", "related_goal", "related_experiment"]);

function parseGoalLinks(attributes: FrontmatterObject) {
  return goalLinks.read(extractHealthEntityRegistryLinks("goal", attributes));
}

const goalTargetPrefixes: Record<GoalLinkType, string> = {
  parent_goal: "goal",
  related_goal: "goal",
  related_experiment: "exp",
};

function normalizeGoalLink(link: GoalLink): GoalLink {
  if (!Object.hasOwn(goalTargetPrefixes, link.type)) {
    throw new VaultError("VAULT_INVALID_INPUT", "links.type is invalid.");
  }
  const prefix = goalTargetPrefixes[link.type];
  const targetId = normalizeRecordIdList([link.targetId], "links.targetId", prefix)?.[0];
  if (!targetId) {
    throw new VaultError("VAULT_INVALID_INPUT", "links.targetId is invalid.");
  }
  return { type: link.type, targetId };
}

function canonicalizeGoalRelations(input: {
  goalId: string;
  links?: readonly GoalLink[] | null;
  parentGoalId?: string | null;
  relatedGoalIds?: string[];
  relatedExperimentIds?: string[];
}): Pick<GoalEntity, "parentGoalId" | "relatedGoalIds" | "relatedExperimentIds" | "links"> {
  const source = input.links === undefined ? [
    ...(input.parentGoalId ? linksFromIds("parent_goal", [input.parentGoalId]) : []),
    ...linksFromIds("related_goal", input.relatedGoalIds),
    ...linksFromIds("related_experiment", input.relatedExperimentIds),
  ] : input.links ?? [];
  const links = goalLinks.sortedUnique(source.map(normalizeGoalLink));
  let parentGoalId: string | null | undefined = input.parentGoalId === null ? null : undefined;
  for (const link of links) {
    if (link.type === "parent_goal" && link.targetId === input.goalId) {
      throw new VaultError("VAULT_INVALID_INPUT", "parentGoalId may not equal goalId.");
    }

    if (link.type === "related_goal" && link.targetId === input.goalId) {
      throw new VaultError("VAULT_INVALID_INPUT", "relatedGoalIds may not include goalId.");
    }

    if (link.type === "parent_goal") {
      if (parentGoalId && parentGoalId !== link.targetId) {
        throw new VaultError("VAULT_INVALID_INPUT", "Goal may not reference multiple parentGoalId values.");
      }

      parentGoalId = link.targetId;
    }
  }
  return {
    parentGoalId,
    relatedGoalIds: linkTargetIds(links, "related_goal"),
    relatedExperimentIds: linkTargetIds(links, "related_experiment"),
    links,
  };
}

function buildBody(record: GoalEntity): string {
  const relations = canonicalizeGoalRelations(record);

  return buildMarkdownBody(
    record.title,
    detailList([
      ["Status", record.status],
      ["Horizon", record.horizon],
      ["Priority", record.priority],
    ]),
    [
      section(
        "Window",
        detailList([
          ["Start", record.window.startAt],
          ["Target", record.window.targetAt],
        ]),
      ),
      section(
        "Relationships",
        detailList([
          ["Parent goal", relations.parentGoalId],
        ]),
      ),
      listSection("Related Goals", relations.relatedGoalIds),
      listSection("Related Experiments", relations.relatedExperimentIds),
      listSection("Domains", record.domains),
    ],
  );
}

function parseGoalStoredDocument(
  attributes: FrontmatterObject,
  relativePath: string,
  markdown: string,
): GoalStoredDocument {
  const parsed = parseGoalFrontmatter(attributes);
  if (
    parsed.schemaVersion !== GOAL_SCHEMA_VERSION ||
    parsed.docType !== GOAL_DOC_TYPE
  ) {
    throw new VaultError(
      "VAULT_INVALID_GOAL",
      "Goal registry document has an unexpected shape.",
    );
  }
  const links = parseGoalLinks(attributes);
  const relations = canonicalizeGoalRelations({
    goalId: parsed.goalId,
    links,
    parentGoalId: parsed.parentGoalId === null ? null : undefined,
  });

  const entity = stripUndefined({
    schemaVersion: GOAL_SCHEMA_VERSION,
    docType: GOAL_DOC_TYPE,
    goalId: requireString(parsed.goalId, "goalId", 64),
    slug: requireString(parsed.slug, "slug", 160),
    title: requireString(parsed.title, "title", 160),
    status: optionalEnum(parsed.status, GOAL_STATUSES, "status") ?? "active",
    horizon: optionalEnum(parsed.horizon, GOAL_HORIZONS, "horizon") ?? "ongoing",
    priority: normalizePriority(parsed.priority),
    window: normalizeGoalWindow(parsed.window, "window"),
    ...relations,
    metricTargets: parsed.metricTargets,
    commonsGoalRef: parsed.commonsGoalRef,
    domains: normalizeDomainList(parsed.domains, "domains"),
  }) as GoalEntity;

  return {
    entity,
    document: {
      relativePath,
      markdown,
    },
  };
}

function buildAttributes(record: GoalEntity): FrontmatterObject {
  const relations = canonicalizeGoalRelations(record);

  return stripUndefined({
    schemaVersion: GOAL_SCHEMA_VERSION,
    docType: GOAL_DOC_TYPE,
    goalId: record.goalId,
    slug: record.slug,
    title: record.title,
    status: record.status,
    horizon: record.horizon,
    priority: record.priority,
    window: stripUndefined({
      startAt: record.window.startAt,
      targetAt: record.window.targetAt,
    }) as FrontmatterObject,
    parentGoalId: relations.parentGoalId,
    relatedGoalIds: relations.relatedGoalIds,
    relatedExperimentIds: relations.relatedExperimentIds,
    links: frontmatterLinkObjects(relations.links),
    metricTargets: record.metricTargets,
    commonsGoalRef: record.commonsGoalRef,
    domains: record.domains,
  }) as FrontmatterObject;
}

const goalRegistryApi = createMarkdownRegistryApi<GoalStoredDocument>({
  directory: GOALS_DIRECTORY,
  recordFromParts: parseGoalStoredDocument,
  isExpectedRecord: (record) =>
    record.entity.docType === GOAL_DOC_TYPE && record.entity.schemaVersion === GOAL_SCHEMA_VERSION,
  invalidCode: "VAULT_INVALID_GOAL",
  invalidMessage: "Goal registry document has an unexpected shape.",
  sortRecords: (records) =>
    records.sort(
      (left, right) =>
        right.entity.priority - left.entity.priority ||
        left.entity.window.startAt.localeCompare(right.entity.window.startAt) ||
        left.entity.title.localeCompare(right.entity.title) ||
        left.entity.goalId.localeCompare(right.entity.goalId),
    ),
  getRecordId: (record) => record.entity.goalId,
  getRecordSlug: (record) => record.entity.slug,
  getRecordRelativePath: (record) => record.document.relativePath,
  conflictCode: "VAULT_GOAL_CONFLICT",
  conflictMessage: "Goal id and slug resolve to different records.",
  readMissingCode: "VAULT_GOAL_MISSING",
  readMissingMessage: "Goal was not found.",
  createRecordId: () => generateRecordId("goal"),
  operationType: "goal_upsert",
  summary: (recordId) => `Upsert goal ${recordId}`,
  audit: {
    action: "goal_upsert",
    commandName: "core.upsertGoal",
    summary: (_created, recordId) => `Upserted goal ${recordId}.`,
  },
});
const goalRegistryResource = canonicalLogicalResource("bank/goals", GOALS_DIRECTORY);

function ensureGoalLinks(record: GoalEntity): GoalEntity {
  return {
    ...record,
    ...canonicalizeGoalRelations(record),
  };
}

export async function upsertGoal(input: UpsertGoalInput): Promise<UpsertGoalResult> {
  return await withCanonicalResourceLocks({
    vaultRoot: input.vaultRoot,
    resources: [goalRegistryResource],
    run: () => upsertGoalWithLatestRecord(input),
  });
}

async function upsertGoalWithLatestRecord(input: UpsertGoalInput): Promise<UpsertGoalResult> {
  const normalizedGoalId = normalizeId(input.goalId, "goalId", "goal");
  const requestedSlug = normalizeUpsertSelectorSlug(input.slug, input.title);
  const existingRecord = await goalRegistryApi.resolveExistingRecord({
    vaultRoot: input.vaultRoot,
    recordId: normalizedGoalId,
    slug: requestedSlug,
  });
  if (
    input.requireExistingGoalId
    && existingRecord?.entity.goalId !== normalizedGoalId
  ) {
    throw new VaultError("VAULT_GOAL_MISSING", "Goal was not found.");
  }
  const existingEntity = existingRecord?.entity;
  const title = requireString(input.title ?? existingEntity?.title, "title", 160);
  const existingWindow = existingEntity?.window;
  let startAt = input.window?.startAt ?? existingWindow?.startAt;
  if (startAt === undefined) {
    const vault = await loadVault({ vaultRoot: input.vaultRoot });
    startAt = toLocalDayKey(new Date(), vault.metadata.timezone ?? defaultTimeZone(), "window.startAt");
  }
  return goalRegistryApi.upsertRecord({
    vaultRoot: input.vaultRoot,
    existingRecord,
    recordId: normalizedGoalId,
    requestedSlug,
    defaultSlug: normalizeUpsertSelectorSlug(undefined, title) ?? "",
    buildDocument: (target) => {
      const parentGoalId = resolveOptionalUpsertValue(
        input.parentGoalId,
        existingEntity?.parentGoalId,
        (value) => (value === null ? null : normalizeId(value, "parentGoalId", "goal")),
      );
      const relatedGoalIds = resolveOptionalUpsertValue(
        input.relatedGoalIds,
        existingEntity?.relatedGoalIds,
        (value) => normalizeRecordIdList(value, "relatedGoalIds", "goal"),
      );
      const relatedExperimentIds = resolveOptionalUpsertValue(
        input.relatedExperimentIds,
        existingEntity?.relatedExperimentIds,
        (value) => normalizeRecordIdList(value, "relatedExperimentIds", "exp"),
      );
      const entity = ensureGoalLinks(
        stripUndefined({
          schemaVersion: GOAL_SCHEMA_VERSION,
          docType: GOAL_DOC_TYPE,
          goalId: target.recordId,
          slug: target.slug,
          title,
          status: resolveRequiredUpsertValue(input.status, existingEntity?.status, "active", (value) =>
            optionalEnum(value, GOAL_STATUSES, "status") ?? "active",
          ),
          horizon: resolveRequiredUpsertValue(input.horizon, existingEntity?.horizon, "ongoing", (value) =>
            optionalEnum(value, GOAL_HORIZONS, "horizon") ?? "ongoing",
          ),
          priority: resolveRequiredUpsertValue(input.priority, existingEntity?.priority, 5, normalizePriority),
          window: normalizeGoalWindow(
            {
              startAt,
              targetAt:
                input.window?.targetAt === undefined ? existingWindow?.targetAt : input.window.targetAt,
            },
            "window",
          ),
          parentGoalId,
          relatedGoalIds,
          relatedExperimentIds,
          links:
            input.links !== undefined
              ? input.links
              : input.parentGoalId !== undefined ||
                  input.relatedGoalIds !== undefined ||
                  input.relatedExperimentIds !== undefined
                ? undefined
                : existingEntity?.links,
          metricTargets: resolveOptionalUpsertValue(
            input.metricTargets,
            existingEntity?.metricTargets,
            (value) => normalizeGoalMetricTargets(value, "metricTargets"),
          ),
          commonsGoalRef: resolveOptionalUpsertValue(
            input.commonsGoalRef,
            existingEntity?.commonsGoalRef,
            normalizeCommonsGoalRef,
          ),
          domains: resolveOptionalUpsertValue(input.domains, existingEntity?.domains, (value) =>
            normalizeDomainList(value, "domains"),
          ),
        }) as GoalEntity,
      );
      const attributes = buildAttributes(entity);

      return {
        attributes,
        body: buildBody(entity),
      };
    },
  });
}

export async function listGoals(vaultRoot: string): Promise<GoalStoredDocument[]> {
  return goalRegistryApi.listRecords(vaultRoot);
}

export async function readGoal({
  vaultRoot,
  goalId,
  slug,
}: ReadGoalInput): Promise<GoalStoredDocument> {
  const normalizedGoalId = normalizeId(goalId, "goalId", "goal");
  const normalizedSlug = normalizeSelectorSlug(slug);
  return goalRegistryApi.readRecord({
    vaultRoot,
    recordId: normalizedGoalId,
    slug: normalizedSlug,
  });
}

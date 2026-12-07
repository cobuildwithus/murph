import {
  getBankEntityRegistryProjectionMetadata,
  isExpectedHabitatAspectRelativePath,
  requireBankEntityRegistryDefinition,
  type BankEntityDefinitionWithRegistry,
  type BankEntityKind,
  type BankEntityRegistryProjectionHelpers,
  type BankEntityRegistryProjectionSortBehavior,
  type CommonsGoalRef,
  type FamilyConditionHistoryEntry,
  type NutritionData,
  type NutritionProvenance,
} from "@murphai/contracts";
import {
  applyLimit,
  compareNullableStrings,
  firstBoolean,
  firstNumber,
  firstObject,
  firstString,
  firstStringArray,
  matchesLookup,
  matchesStatus,
  matchesText,
  pathSlug,
} from "./shared.ts";
import {
  DEFAULT_FILE_READ_CONCURRENCY,
  mapWithConcurrency,
  readMarkdownDocument,
  walkRelativeFiles,
} from "./loaders.ts";
import type {
  FrontmatterObject,
  MarkdownDocumentRecord,
} from "./shared.ts";
export type {
  RegistryDocumentEnvelope,
  RegistryMarkdownRecord,
  RegistryQueryEntity,
  RegistryStoredDocument,
} from "./registry-record.ts";
import type {
  RegistryQueryEntity,
  RegistryStoredDocument,
} from "./registry-record.ts";

export interface RegistryListOptions {
  status?: string | string[];
  text?: string;
  limit?: number;
}

interface RegistryDefinition<TEntity extends RegistryQueryEntity> {
  acceptRecord?: (record: RegistryStoredDocument<TEntity>) => boolean;
  compare: (left: TEntity, right: TEntity) => number;
  registry: BankEntityDefinitionWithRegistry["registry"];
  transform(
    base: RegistryQueryEntity,
    attributes: FrontmatterObject,
    relativePath: string,
  ): TEntity;
}

const registryProjectionHelpers: BankEntityRegistryProjectionHelpers = {
  firstBoolean,
  firstNumber,
  firstObject,
  firstString,
  firstStringArray,
};

function buildPriorityTitleComparator<
  TEntity extends RegistryQueryEntity & { priority: number | null },
>(
  left: TEntity,
  right: TEntity,
): number {
  const leftPriority = left.priority ?? Number.MAX_SAFE_INTEGER;
  const rightPriority = right.priority ?? Number.MAX_SAFE_INTEGER;

  if (leftPriority !== rightPriority) {
    return leftPriority - rightPriority;
  }

  return compareNullableStrings(left.title, right.title);
}

function compareRegistryRecords<TEntity extends RegistryQueryEntity>(
  sortBehavior: BankEntityRegistryProjectionSortBehavior | undefined,
): (left: TEntity, right: TEntity) => number {
  if (sortBehavior === "priority-title") {
    return buildPriorityTitleComparator as (left: TEntity, right: TEntity) => number;
  }

  if (sortBehavior === "gene-title") {
    return (left: TEntity, right: TEntity) =>
      compareNullableStrings(
        (left as TEntity & { gene?: string | null }).gene ?? null,
        (right as TEntity & { gene?: string | null }).gene ?? null,
      ) || compareNullableStrings(left.title, right.title);
  }

  return (left, right) => compareNullableStrings(left.title, right.title);
}

function createBankEntityRegistryDefinition<TEntity extends RegistryQueryEntity>(
  kind: BankEntityKind,
): RegistryDefinition<TEntity> {
  const { registry } = requireBankEntityRegistryDefinition(kind);
  const projection = getBankEntityRegistryProjectionMetadata(kind);

  return {
    compare: compareRegistryRecords(projection.sortBehavior),
    registry,
    transform(base, attributes, relativePath) {
      return {
        ...base,
        ...projection.transform({
          attributes,
          helpers: registryProjectionHelpers,
          relativePath,
        }),
      } as TEntity;
    },
  };
}

export function toRegistryRecord<TEntity extends RegistryQueryEntity>(
  document: MarkdownDocumentRecord,
  definition: RegistryDefinition<TEntity>,
): RegistryStoredDocument<TEntity> | null {
  const slug = firstString(document.attributes, ["slug"]) ?? pathSlug(document.relativePath);
  const id = firstString(document.attributes, definition.registry.idKeys);
  if (!id) {
    return null;
  }

  const entity = definition.transform(
    {
      id,
      slug,
      title: firstString(document.attributes, definition.registry.titleKeys),
      status: firstString(document.attributes, definition.registry.statusKeys),
    },
    document.attributes,
    document.relativePath,
  );

  const record: RegistryStoredDocument<TEntity> = {
    entity,
    document: {
      relativePath: document.relativePath,
      markdown: document.markdown,
      body: document.body,
      attributes: document.attributes,
    },
  };

  if (definition.acceptRecord && !definition.acceptRecord(record)) {
    return null;
  }

  return record;
}

export function sortRegistryRecords<TEntity extends RegistryQueryEntity>(
  records: RegistryStoredDocument<TEntity>[],
  definition: RegistryDefinition<TEntity>,
): RegistryStoredDocument<TEntity>[] {
  return records.sort((left, right) => definition.compare(left.entity, right.entity));
}

function matchesRegistryOptions<TEntity extends RegistryQueryEntity>(
  record: RegistryStoredDocument<TEntity>,
  options: RegistryListOptions,
): boolean {
  return (
    matchesStatus(record.entity.status, options.status) &&
    matchesText(
      [
        record.entity.id,
        record.entity.slug,
        record.entity.title,
        record.document.body,
        record.document.attributes,
      ],
      options.text,
    )
  );
}

async function loadRegistry<TEntity extends RegistryQueryEntity>(
  vaultRoot: string,
  definition: RegistryDefinition<TEntity>,
): Promise<RegistryStoredDocument<TEntity>[]> {
  const relativePaths = await walkRelativeFiles(vaultRoot, definition.registry.directory, ".md");
  const records = await mapWithConcurrency(relativePaths, DEFAULT_FILE_READ_CONCURRENCY, async (relativePath) =>
    toRegistryRecord(await readMarkdownDocument(vaultRoot, relativePath), definition),
  );
  return sortRegistryRecords(records.filter((record) => record !== null), definition);
}

export function createRegistryQueries<TEntity extends RegistryQueryEntity>(
  definition: RegistryDefinition<TEntity>,
) {
  return {
    async list(vaultRoot: string, options: RegistryListOptions = {}): Promise<RegistryStoredDocument<TEntity>[]> {
      const records = await loadRegistry(vaultRoot, definition);
      return applyLimit(records.filter((record) => matchesRegistryOptions(record, options)), options.limit);
    },
    async read(vaultRoot: string, recordId: string): Promise<RegistryStoredDocument<TEntity> | null> {
      const records = await loadRegistry(vaultRoot, definition);
      return records.find((record) => record.entity.id === recordId) ?? null;
    },
    async show(vaultRoot: string, lookup: string): Promise<RegistryStoredDocument<TEntity> | null> {
      const records = await loadRegistry(vaultRoot, definition);
      return records.find(({ entity }) => matchesLookup(lookup, entity.id, entity.slug, entity.title)) ?? null;
    },
  };
}

export interface GoalQueryEntity extends RegistryQueryEntity {
  commonsGoalRef: CommonsGoalRef | null;
  horizon: string | null;
  priority: number | null;
  windowStartAt: string | null;
  windowTargetAt: string | null;
  parentGoalId: string | null;
  relatedGoalIds: string[];
  relatedExperimentIds: string[];
  domains: string[];
}

export type GoalQueryRecord = RegistryStoredDocument<GoalQueryEntity>;

export const goalRegistryDefinition: RegistryDefinition<GoalQueryEntity> =
  createBankEntityRegistryDefinition("goal");

export interface ConditionQueryEntity extends RegistryQueryEntity {
  clinicalStatus: string | null;
  verificationStatus: string | null;
  assertedOn: string | null;
  resolvedOn: string | null;
  severity: string | null;
  bodySites: string[];
  relatedGoalIds: string[];
  relatedRegimenIds: string[];
  note: string | null;
}

export type ConditionQueryRecord = RegistryStoredDocument<ConditionQueryEntity>;

export const conditionRegistryDefinition: RegistryDefinition<ConditionQueryEntity> =
  createBankEntityRegistryDefinition("condition");

export interface AllergyQueryEntity extends RegistryQueryEntity {
  substance: string | null;
  criticality: string | null;
  reaction: string | null;
  recordedOn: string | null;
  relatedConditionIds: string[];
  note: string | null;
}

export type AllergyQueryRecord = RegistryStoredDocument<AllergyQueryEntity>;

export const allergyRegistryDefinition: RegistryDefinition<AllergyQueryEntity> =
  createBankEntityRegistryDefinition("allergy");

export interface SupplementIngredientQueryRecord {
  compound: string;
  label: string | null;
  amount: number | null;
  unit: string | null;
  active: boolean;
  note: string | null;
}

export interface RegimenQueryEntity extends RegistryQueryEntity {
  kind: string | null;
  startedOn: string | null;
  stoppedOn: string | null;
  substance: string | null;
  dose: number | null;
  unit: string | null;
  schedule: string | null;
  brand: string | null;
  manufacturer: string | null;
  servingSize: string | null;
  ingredients: SupplementIngredientQueryRecord[];
  relatedGoalIds: string[];
  relatedConditionIds: string[];
  relatedRegimenIds: string[];
  group: string | null;
}

export type RegimenQueryRecord = RegistryStoredDocument<RegimenQueryEntity>;

export const regimenRegistryDefinition: RegistryDefinition<RegimenQueryEntity> =
  createBankEntityRegistryDefinition("regimen");

export interface FamilyQueryEntity extends RegistryQueryEntity {
  relationship: string | null;
  deceased: boolean | null;
  conditions: string[];
  conditionHistory: FamilyConditionHistoryEntry[];
  relatedVariantIds: string[];
  note: string | null;
}

export type FamilyQueryRecord = RegistryStoredDocument<FamilyQueryEntity>;

export const familyRegistryDefinition: RegistryDefinition<FamilyQueryEntity> =
  createBankEntityRegistryDefinition("family");

export interface GeneticsQueryEntity extends RegistryQueryEntity {
  gene: string | null;
  zygosity: string | null;
  significance: string | null;
  inheritance: string | null;
  sourceFamilyMemberIds: string[];
  note: string | null;
}

export type GeneticsQueryRecord = RegistryStoredDocument<GeneticsQueryEntity>;

export const geneticsRegistryDefinition: RegistryDefinition<GeneticsQueryEntity> =
  createBankEntityRegistryDefinition("genetics");

export interface FoodNutritionQueryValue {
  perServing: NutritionData | null;
  provenance: NutritionProvenance | null;
}

export interface FoodQueryEntity extends RegistryQueryEntity {
  summary: string | null;
  kind: string | null;
  brand: string | null;
  vendor: string | null;
  location: string | null;
  serving: string | null;
  nutrition: FoodNutritionQueryValue | null;
  aliases: string[];
  ingredients: string[];
  tags: string[];
  note: string | null;
  attachedRegimenIds: string[];
}

export type FoodQueryRecord = RegistryStoredDocument<FoodQueryEntity>;

export const foodRegistryDefinition: RegistryDefinition<FoodQueryEntity> =
  createBankEntityRegistryDefinition("food");

export interface RecipeQueryEntity extends RegistryQueryEntity {
  summary: string | null;
  cuisine: string | null;
  dishType: string | null;
  source: string | null;
  servings: number | null;
  prepTimeMinutes: number | null;
  cookTimeMinutes: number | null;
  totalTimeMinutes: number | null;
  tags: string[];
  ingredients: string[];
  steps: string[];
  relatedGoalIds: string[];
  relatedConditionIds: string[];
}

export type RecipeQueryRecord = RegistryStoredDocument<RecipeQueryEntity>;

export const recipeRegistryDefinition: RegistryDefinition<RecipeQueryEntity> =
  createBankEntityRegistryDefinition("recipe");

export interface ProviderQueryEntity extends RegistryQueryEntity {
  specialty: string | null;
  organization: string | null;
  location: string | null;
  website: string | null;
  phone: string | null;
  note: string | null;
  aliases: string[];
}

export type ProviderQueryRecord = RegistryStoredDocument<ProviderQueryEntity>;

export const providerRegistryDefinition: RegistryDefinition<ProviderQueryEntity> =
  createBankEntityRegistryDefinition("provider");

export interface HabitatQueryEntity extends RegistryQueryEntity {
  domain: string | null;
  aspect: string | null;
  indicators: Record<string, unknown> | null;
  indicatorNotes: Record<string, unknown> | null;
  indicatorRecordedAt: Record<string, unknown> | null;
  note: string | null;
}

export type HabitatQueryRecord = RegistryStoredDocument<HabitatQueryEntity>;

export const habitatRegistryDefinition: RegistryDefinition<HabitatQueryEntity> = {
  ...createBankEntityRegistryDefinition("habitat"),
  acceptRecord: isExpectedHabitatRegistryRecord,
};

function isExpectedHabitatRegistryRecord(
  record: RegistryStoredDocument<HabitatQueryEntity>,
): boolean {
  const aspect = record.entity.aspect;

  return (
    typeof aspect === "string" &&
    isExpectedHabitatAspectRelativePath(aspect, record.document.relativePath)
  );
}

export interface WorkoutFormatQueryEntity extends RegistryQueryEntity {
  summary: string | null;
  activityType: string | null;
  durationMinutes: number | null;
  distanceKm: number | null;
  template: Record<string, unknown> | null;
  tags: string[];
  note: string | null;
  templateText: string | null;
}

export type WorkoutFormatQueryRecord =
  RegistryStoredDocument<WorkoutFormatQueryEntity>;

export const workoutFormatRegistryDefinition: RegistryDefinition<WorkoutFormatQueryEntity> =
  createBankEntityRegistryDefinition("workout_format");

export {
  type RegistryDefinition,
};

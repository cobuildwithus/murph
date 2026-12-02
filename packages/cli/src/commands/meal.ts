import { Cli, z } from 'incur'
import {
  MEAL_MICRONUTRIENT_KEYS,
  MEAL_NAME_GUIDANCE,
  mealNameViolation,
  NUTRITION_CONFIDENCE_LEVELS,
  NUTRITION_PROVENANCE_SOURCES,
  type DailyNutritionResponseCardV2,
  type EventSource,
  type MealNutrition,
  dailyNutritionResponseCardV2AuthoringSchema,
  eventSourceSchema,
  mealNutritionSchema,
} from '@murphai/contracts'
import { VaultCliError } from '@murphai/operator-config/vault-cli-errors'
import {
  isoTimestampSchema,
  localDateSchema,
  occurredAtOptionSchema,
  listResultSchema,
  mealAddResultSchema,
  pathSchema,
  recordListResultSchema,
  recordShowResultSchema,
  showResultSchema,
  timeZoneSchema,
} from '@murphai/operator-config/vault-cli-contracts'
import {
  inputFileOptionSchema,
  loadJsonInputObject,
} from '@murphai/vault-usecases/json-input'
import { normalizeRepeatableFlagOption } from '@murphai/vault-usecases/option-utils'
import {
  deleteMealRecord,
  editMealRecord,
  listAutomaticMealPhotoCloseoutWorkRecords,
  listMealRecords,
  mealLookupSchema,
  rawImportManifestResultSchema,
  removeAutomaticMealPhotoRecord,
  showMealManifest,
  showMealRecord,
} from '@murphai/vault-usecases/records'
import type { VaultServices } from '@murphai/vault-usecases'
import { loadImportersRuntimeModule } from '@murphai/vault-usecases/runtime'
import { registerArtifactBackedEntityGroup } from './entity-command-groups.js'
import {
  appendTypedClear,
  appendTypedSet,
  createEntityDeleteCommandConfig,
  createEventBackedEntityEditCommandConfig,
  emptyToUndefined,
} from './record-mutation-command-helpers.js'
import {
  assertOrderedDateRange,
  commonListLimitOptionSchema,
} from './command-factory-primitives.js'
import { normalizeOccurredAtOption } from './occurred-at-option.js'
import { publicValidationIssue } from './public-validation-issue.js'
import {
  projectRecordListResult,
  projectRecordShowResult,
} from './record-read-projection.js'

const mealNameGuidance = MEAL_NAME_GUIDANCE
const mealNameSchema = z.string().trim().describe(mealNameGuidance)

function validateMealName(name: string | undefined, required = false): string | undefined {
  if (name === undefined) {
    if (!required) return undefined
    throw new VaultCliError('invalid_option', 'Supply a short dish name with --name; no meal was written.', {
      hint: mealNameGuidance, retryable: false, stage: 'validation',
    })
  }
  if (mealNameViolation(name) !== null) {
    throw new VaultCliError('invalid_option', 'Meal name must be a short sentence-case dish name.', {
      hint: `${mealNameGuidance} Retry with a short name; no meal was written.`,
      issues: [publicValidationIssue({ code: 'custom' }, ['name'])],
      retryable: false,
      stage: 'validation',
    })
  }
  return name
}

const mealIngredientsSchema = z
  .array(z.string().trim().min(1).max(4000))
  .max(100)
  .optional()
const nutritionProvenanceSourceSchema = z.enum(NUTRITION_PROVENANCE_SOURCES)
const nutritionConfidenceLevelSchema = z.enum(NUTRITION_CONFIDENCE_LEVELS)

type MealNutritionProvenanceSource = z.infer<typeof nutritionProvenanceSourceSchema>
type MealNutritionConfidenceLevel = z.infer<typeof nutritionConfidenceLevelSchema>

interface MealAddTypedNutritionOptions {
  nutritionCalories?: number
  nutritionProteinGrams?: number
  nutritionCarbsGrams?: number
  nutritionFatGrams?: number
  nutritionFiberGrams?: number
  nutritionSource?: MealNutritionProvenanceSource
  nutritionConfidence?: MealNutritionConfidenceLevel
  nutritionSourceDetail?: string
}

const mealInputPayloadSchema = z
  .object({
    photo: pathSchema.optional(),
    photoPath: pathSchema.optional(),
    audio: pathSchema.optional(),
    audioPath: pathSchema.optional(),
    name: mealNameSchema.optional(),
    note: z.string().trim().min(1).optional(),
    occurredAt: occurredAtOptionSchema.optional(),
    source: eventSourceSchema.optional(),
    ingredients: mealIngredientsSchema,
    nutrition: mealNutritionSchema.optional(),
  })
  .strict()

type StructuredMealPayload = {
  name?: string
  photo?: string
  audio?: string
  note?: string
  occurredAt?: string
  source?: EventSource
  ingredients?: string[]
  nutrition?: MealNutrition
}

const mealInputPayloadShapeDescription = [
  'Structured payload object keys:',
  '`photo` or `photoPath` for an optional meal photo path;',
  '`audio` or `audioPath` for an optional audio note path;',
  '`name` for the short dish name; `note` for description, portions, places, and uncertainty;',
  '`occurredAt` and `source` for the saved event fields;',
  '`ingredients` as a string array;',
  '`nutrition` as `{ totals?: { calories?, proteinGrams?, carbsGrams?, fatGrams?, fiberGrams?, waterGrams? }, micros?: { <supported bounded nutrient keys> }, provenance?: { source, confidence?, sourceDetail? } }`.',
].join(' ')

function formatSchemaIssues(
  issues: readonly { code: string; path: PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'value'
      const message = issue.code === 'unrecognized_keys' && issue.path.length === 0
        ? 'contains an unsupported field'
        : issue.message
      return `${path}: ${message}`
    })
    .join('; ')
}

function mealPayloadIssuePublicPath(
  path: readonly PropertyKey[],
): readonly (string | number)[] {
  return path.every(
    (segment): segment is string | number =>
      typeof segment === 'string' ||
      (typeof segment === 'number' &&
        Number.isSafeInteger(segment) &&
        segment >= 0),
  )
    ? path
    : []
}

function throwMealPathAliasConflict(
  canonicalField: 'audio' | 'photo',
  aliasField: 'audioPath' | 'photoPath',
): never {
  throw new VaultCliError(
    'invalid_payload',
    `Meal payload is not valid. ${canonicalField} and ${aliasField} must match when both are provided.`,
    {
      hint: `Use either ${canonicalField} or ${aliasField}, or pass the same path in both fields. No meal was written.`,
      issues: [
        publicValidationIssue({ code: 'custom' }, [canonicalField]),
        publicValidationIssue({ code: 'custom' }, [aliasField]),
      ],
      retryable: false,
      stage: 'validation',
    },
  )
}

function assertMatchingMealPathAliases(payload: {
  audio?: string
  audioPath?: string
  photo?: string
  photoPath?: string
}): void {
  if (
    payload.photo !== undefined &&
    payload.photoPath !== undefined &&
    payload.photo !== payload.photoPath
  ) {
    throwMealPathAliasConflict('photo', 'photoPath')
  }
  if (
    payload.audio !== undefined &&
    payload.audioPath !== undefined &&
    payload.audio !== payload.audioPath
  ) {
    throwMealPathAliasConflict('audio', 'audioPath')
  }
}

function hasMeaningfulMealNutrition(nutrition: MealNutrition | undefined): boolean {
  if (!nutrition) {
    return false
  }

  return Boolean(
    Object.keys(nutrition.totals ?? {}).length > 0 ||
      Object.keys(nutrition.micros ?? {}).length > 0 ||
      Object.keys(nutrition.provenance ?? {}).length > 0,
  )
}

function stringArrayOption(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }

  if (!value.every((entry): entry is string => typeof entry === 'string')) {
    return undefined
  }

  return value
}

function numberOption(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function stringOption(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function nutritionSourceOption(
  value: unknown,
): MealNutritionProvenanceSource | undefined {
  return typeof value === 'string'
    ? nutritionProvenanceSourceSchema.parse(value)
    : undefined
}

function nutritionConfidenceOption(
  value: unknown,
): MealNutritionConfidenceLevel | undefined {
  return typeof value === 'string'
    ? nutritionConfidenceLevelSchema.parse(value)
    : undefined
}

function buildMealNutritionFromOptions(
  payloadNutrition: MealNutrition | undefined,
  options: MealAddTypedNutritionOptions,
): MealNutrition | undefined {
  const totals: NonNullable<MealNutrition['totals']> = {
    ...(payloadNutrition?.totals ?? {}),
  }
  for (const [key, value] of [
    ['calories', options.nutritionCalories],
    ['proteinGrams', options.nutritionProteinGrams],
    ['carbsGrams', options.nutritionCarbsGrams],
    ['fatGrams', options.nutritionFatGrams],
    ['fiberGrams', options.nutritionFiberGrams],
  ] as const) {
    if (value !== undefined) totals[key] = value
  }

  const payloadProvenance: Partial<NonNullable<MealNutrition['provenance']>> =
    payloadNutrition?.provenance ?? {}
  const provenanceSource = options.nutritionSource ?? payloadProvenance.source
  const provenanceConfidence = options.nutritionConfidence ?? payloadProvenance.confidence
  const provenanceSourceDetail = options.nutritionSourceDetail ?? payloadProvenance.sourceDetail
  const typedProvenanceProvided =
    options.nutritionSource !== undefined ||
    options.nutritionConfidence !== undefined ||
    options.nutritionSourceDetail !== undefined
  const hasTotals = Object.values(totals).some((value) => value !== undefined)
  const hasProvenance =
    provenanceSource !== undefined ||
    provenanceConfidence !== undefined ||
    provenanceSourceDetail !== undefined

  if (typedProvenanceProvided && provenanceSource === undefined) {
    throw new VaultCliError(
      'invalid_option',
      '--nutrition-source is required when nutrition provenance options are provided.',
    )
  }

  if (!hasTotals && !hasProvenance) {
    return payloadNutrition
  }

  const nutrition: MealNutrition = {
    ...(payloadNutrition?.micros
      ? { micros: payloadNutrition.micros }
      : {}),
  }
  if (hasTotals) {
    nutrition.totals = totals
  }
  if (hasProvenance && provenanceSource !== undefined) {
    nutrition.provenance = {
      source: provenanceSource,
      ...(provenanceConfidence !== undefined
        ? { confidence: provenanceConfidence }
        : {}),
      ...(provenanceSourceDetail !== undefined
        ? { sourceDetail: provenanceSourceDetail }
        : {}),
    }
  }

  return mealNutritionSchema.parse(nutrition)
}

async function loadStructuredMealPayload(inputFile: string): Promise<StructuredMealPayload> {
  const payload = await loadJsonInputObject(inputFile, 'meal payload')
  const parsed = mealInputPayloadSchema.safeParse(payload)

  if (!parsed.success) {
    const unsupportedFieldHint = parsed.error.issues.some(
      (issue) => issue.code === 'unrecognized_keys',
    )
      ? ` ${mealInputPayloadShapeDescription}`
      : ''
    throw new VaultCliError(
      'invalid_payload',
      `Meal payload is not valid. ${formatSchemaIssues(parsed.error.issues)}${unsupportedFieldHint}`,
      {
        issues: parsed.error.issues.map((issue) =>
          publicValidationIssue(
            issue,
            mealPayloadIssuePublicPath(issue.path),
          )
        ),
        retryable: false,
        stage: 'validation',
      },
    )
  }

  assertMatchingMealPathAliases(parsed.data)

  return {
    photo: parsed.data.photo ?? parsed.data.photoPath,
    audio: parsed.data.audio ?? parsed.data.audioPath,
    name: parsed.data.name,
    note: parsed.data.note,
    occurredAt: parsed.data.occurredAt,
    source: parsed.data.source,
    ingredients: parsed.data.ingredients,
    nutrition: parsed.data.nutrition,
  }
}

function assertMealAddHasContent(input: {
  photo?: string
  audio?: string
  note?: string
  ingredients?: string[]
  nutrition?: MealNutrition
}) {
  if (
    input.photo ||
    input.audio ||
    input.note ||
    (input.ingredients?.length ?? 0) > 0 ||
    hasMeaningfulMealNutrition(input.nutrition)
  ) {
    return
  }

  throw new VaultCliError(
    'invalid_option',
    'Meal capture requires --photo, --audio, --note, --ingredient, nutrition options, or meal import-json --input @meal.json with ingredients and/or nutrition.',
  )
}

const mealNutritionMetricSchema = z.object({
  total: z.number().nonnegative().nullable(),
  mealCount: z.number().int().nonnegative(),
})

const mealNutritionTotalsSchema = z.object({
  calories: mealNutritionMetricSchema,
  proteinGrams: mealNutritionMetricSchema,
  carbsGrams: mealNutritionMetricSchema,
  fatGrams: mealNutritionMetricSchema,
  fiberGrams: mealNutritionMetricSchema,
})

const mealNutritionDaySchema = z.object({
  date: localDateSchema,
  mealCount: z.number().int().nonnegative(),
  totals: mealNutritionTotalsSchema,
})

const nutritionTargetResolutionSchema = z.object({
  status: z.enum(['resolved', 'missing', 'conflict', 'incompatible']),
  target: z.number().nullable(),
  provenance: z.array(z.object({
    goalId: z.string(), targetId: z.string(), metricKey: z.string(), unit: z.string(),
    window: z.object({ startAt: localDateSchema.optional(), targetAt: localDateSchema.optional() }),
    startAt: localDateSchema.optional(), targetAt: localDateSchema.optional(),
  })),
})
const mealNutritionGoalContextSchema = z.object({
  localDate: localDateSchema,
  status: z.enum(['ready', 'missing', 'conflict', 'incompatible', 'capacity']),
  activeGoalCount: z.number().int().nonnegative(),
  compatibility: z.enum(['canonical', 'historical-selected', 'historical-rolling-mean']),
  targets: z.object({
    calories: nutritionTargetResolutionSchema, proteinGrams: nutritionTargetResolutionSchema,
    carbsGrams: nutritionTargetResolutionSchema, fatGrams: nutritionTargetResolutionSchema,
    fiberGrams: nutritionTargetResolutionSchema,
  }),
})

const mealNutritionTotalsResultSchema = z.object({
  goalContext: mealNutritionGoalContextSchema.optional(),
  vault: pathSchema.optional(),
  filters: z.object({
    from: localDateSchema.nullable(),
    to: localDateSchema.nullable(),
  }),
  mealCount: z.number().int().nonnegative(),
  totals: mealNutritionTotalsSchema,
  days: z.array(mealNutritionDaySchema).optional(),
})

const mealAddWithDailyTotalsResultSchema = mealAddResultSchema.extend({
  dailyTotals: z.discriminatedUnion('status', [
    z.object({
      status: z.literal('available'),
      data: mealNutritionTotalsResultSchema,
      totalsOnlyCard: dailyNutritionResponseCardV2AuthoringSchema.nullable(),
    }),
    z.object({
      status: z.literal('unavailable'),
      localDate: localDateSchema,
      code: z.string(),
      hint: z.string(),
    }),
  ]).optional(),
})

const mealNutrientSchema = z.object({
  key: z.enum(['waterGrams', ...MEAL_MICRONUTRIENT_KEYS]),
  label: z.string().min(1),
  category: z.enum(['water', 'mineral', 'trace_element', 'vitamin']),
  unit: z.enum(['g', 'mg', 'mcg']),
  total: z.number().nonnegative().nullable(),
  contributingMealCount: z.number().int().nonnegative(),
})

const mealNutrientDaySchema = z.object({
  date: localDateSchema,
  mealCount: z.number().int().nonnegative(),
  nutrients: z.array(mealNutrientSchema),
})

const mealNutrientTotalsResultSchema = z.object({
  vault: pathSchema,
  filters: z.object({
    from: localDateSchema.nullable(),
    to: localDateSchema.nullable(),
  }),
  mealCount: z.number().int().nonnegative(),
  nutrients: z.array(mealNutrientSchema),
  omittedEmptyCount: z.number().int().nonnegative().optional(),
  days: z.array(mealNutrientDaySchema).optional(),
})

const mealAddTypedOptionShape = {
  name: mealNameSchema.optional(),
  withDailyTotals: z.boolean().optional().describe(
    'After saving, return fresh totals and goal context for the saved meal local date. Replaces a separate meal totals --resolve-goals read; does not attach a card or approve numeric suitability. If the read fails the meal is still saved: retry only meal totals, never meal add.',
  ),
  photo: pathSchema
    .optional()
    .describe('Optional meal photo path.'),
  audio: pathSchema
    .optional()
    .describe('Optional audio note path.'),
  note: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Meal description and notes: portions, places, brands, and uncertainty. Keep the short dish name in name.'),
  occurredAt: occurredAtOptionSchema
    .optional()
    .describe('Optional occurrence timestamp in ISO 8601 form or YYYY-MM-DD form.'),
  source: eventSourceSchema
    .optional()
    .describe('Optional event source (`manual`, `import`, `device`, or `derived`).'),
  ingredient: mealIngredientsSchema
    .describe('Optional repeatable meal ingredient. Repeat --ingredient for each item; shell-quote values with spaces, for example --ingredient \'rolled oats\'. Do not comma-delimit multiple ingredients.'),
  nutritionCalories: z
    .number()
    .nonnegative()
    .optional()
    .describe('Optional meal calorie total.'),
  nutritionProteinGrams: z
    .number()
    .nonnegative()
    .optional()
    .describe('Optional meal protein grams.'),
  nutritionCarbsGrams: z
    .number()
    .nonnegative()
    .optional()
    .describe('Optional meal carbohydrate grams.'),
  nutritionFatGrams: z
    .number()
    .nonnegative()
    .optional()
    .describe('Optional meal fat grams.'),
  nutritionFiberGrams: z
    .number()
    .nonnegative()
    .optional()
    .describe('Optional meal fiber grams.'),
  nutritionSource: nutritionProvenanceSourceSchema
    .optional()
    .describe('Optional meal nutrition provenance source.'),
  nutritionConfidence: nutritionConfidenceLevelSchema
    .optional()
    .describe('Optional meal nutrition provenance confidence. Requires --nutrition-source.'),
  nutritionSourceDetail: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .optional()
    .describe('Optional meal nutrition provenance detail. Requires --nutrition-source.'),
}

async function runMealAdd(
  options: Record<string, unknown> & { vault: string },
  services: VaultServices,
  requestId: string | null,
  inputFile?: string,
) {
  const payload = inputFile ? await loadStructuredMealPayload(inputFile) : undefined
  const vaultRoot = String(options.vault ?? '')
  const photoPath =
    stringOption(options.photo) ?? payload?.photo
  const audioPath =
    stringOption(options.audio) ?? payload?.audio
  const name = stringOption(options.name) ?? payload?.name
  const note =
    stringOption(options.note) ?? payload?.note
  const occurredAtInput =
    typeof options.occurredAt === 'string'
      ? options.occurredAt
      : payload?.occurredAt
  const source =
    typeof options.source === 'string'
      ? eventSourceSchema.parse(options.source)
      : payload?.source
  const typedIngredients = normalizeRepeatableFlagOption(
    stringArrayOption(options.ingredient),
    'ingredient',
  )
  const ingredients = typedIngredients ?? payload?.ingredients
  const nutrition = buildMealNutritionFromOptions(payload?.nutrition, {
    nutritionCalories: numberOption(options.nutritionCalories),
    nutritionProteinGrams: numberOption(options.nutritionProteinGrams),
    nutritionCarbsGrams: numberOption(options.nutritionCarbsGrams),
    nutritionFatGrams: numberOption(options.nutritionFatGrams),
    nutritionFiberGrams: numberOption(options.nutritionFiberGrams),
    nutritionSource: nutritionSourceOption(options.nutritionSource),
    nutritionConfidence: nutritionConfidenceOption(
      options.nutritionConfidence,
    ),
    nutritionSourceDetail: stringOption(options.nutritionSourceDetail),
  })

  assertMealAddHasContent({
    photo: photoPath,
    audio: audioPath,
    note,
    ingredients,
    nutrition,
  })

  const validatedName = validateMealName(name, true)

  const importers = (await loadImportersRuntimeModule()).createImporters()
  const mealInput = {
    vaultRoot,
    photoPath,
    audioPath,
    name: validatedName,
    note,
    source,
    ingredients,
    nutrition,
    ...(occurredAtInput
      ? {
          occurredAt: await normalizeOccurredAtOption({
            vault: vaultRoot,
            occurredAt: occurredAtInput,
          }),
        }
      : {}),
  }
  const result = await importers.addMeal(mealInput)

  const saved = {
    vault: vaultRoot,
    mealId: result.mealId,
    eventId: result.event.id,
    lookupId: result.mealId,
    occurredAt: result.event.occurredAt ?? null,
    ...(result.photo?.relativePath ? { photoPath: result.photo.relativePath } : {}),
    ...(result.audio?.relativePath ? { audioPath: result.audio.relativePath } : {}),
    manifestFile: result.manifestPath,
    name: name ?? null,
    note: result.event.note ?? note ?? null,
    source: result.event.source ?? null,
    ingredients: result.event.ingredients ?? null,
    nutrition: result.event.nutrition ?? null,
  }
  if (options.withDailyTotals !== true) return saved

  // The canonical day key, rather than the CLI process clock or UTC date,
  // must select the same meal window as an ordinary totals read.
  const localDate = result.event.dayKey
  try {
    const parsedTotals = mealNutritionTotalsResultSchema.parse(
      await services.query.showMealNutritionTotals({
        vault: vaultRoot,
        requestId,
        from: localDate,
        to: localDate,
        resolveGoals: true,
      }),
    )
    const data = projectMealNutritionTotalsResult(parsedTotals, {
      from: localDate,
      to: localDate,
      stripVault: true,
    })
    return {
      ...saved,
      dailyTotals: {
        status: 'available' as const,
        data,
        totalsOnlyCard: buildTotalsOnlyDailyNutritionCard(data),
      },
    }
  } catch (error) {
    // The write already succeeded. A read failure must not turn it into a
    // retryable mutation and cause a duplicate meal.
    return {
      ...saved,
      dailyTotals: {
        status: 'unavailable' as const,
        localDate,
        code: error instanceof VaultCliError ? error.code : 'meal_daily_totals_unavailable',
        hint: `Meal saved. Retry only meal totals --from ${localDate} --to ${localDate} --resolve-goals; do not repeat meal add.`,
      },
    }
  }
}

const DAILY_NUTRITION_CARD_METRICS = [
  'calories', 'proteinGrams', 'carbsGrams', 'fatGrams', 'fiberGrams',
] as const

/**
 * Copies the fresh canonical day into the totals-only card so a routine meal
 * log can attach it without re-authoring numbers. This shortcut is only for
 * missing goals and complete coverage; other cases yield null.
 */
function buildTotalsOnlyDailyNutritionCard(
  data: z.infer<typeof mealNutritionTotalsResultSchema>,
): DailyNutritionResponseCardV2 | null {
  const localDate = data.goalContext?.localDate
  if (data.goalContext?.status !== 'missing' || !localDate) return null
  if (DAILY_NUTRITION_CARD_METRICS.some((metric) =>
    data.totals[metric].total === null || data.totals[metric].mealCount !== data.mealCount)) {
    return null
  }
  const card = dailyNutritionResponseCardV2AuthoringSchema.safeParse({
    kind: 'daily_nutrition',
    version: 2,
    localDate,
    mealCount: data.mealCount,
    totals: Object.fromEntries(DAILY_NUTRITION_CARD_METRICS.map((metric) =>
      [metric, { total: data.totals[metric].total, mealCount: data.totals[metric].mealCount }])),
    goals: Object.fromEntries(DAILY_NUTRITION_CARD_METRICS.map((metric) => [metric, null])),
  })
  return card.success ? card.data : null
}

function projectMealNutritionTotalsResult(
  result: z.infer<typeof mealNutritionTotalsResultSchema>,
  options: {
    from?: string
    to?: string
    stripVault?: boolean
  },
): z.infer<typeof mealNutritionTotalsResultSchema> {
  const omitSingleDay = options.from !== undefined && options.from === options.to
  const projected = { ...result }
  if (options.stripVault) {
    delete projected.vault
  }
  if (omitSingleDay) {
    delete projected.days
  }
  return projected
}

function projectMealNutrientTotalsResult(
  result: {
    vault: string
    filters: { from: string | null; to: string | null }
    mealCount: number
    nutrients: Array<z.infer<typeof mealNutrientSchema>>
    days: Array<z.infer<typeof mealNutrientDaySchema>>
  },
  options: {
    from?: string
    to?: string
    includeEmpty: boolean
  },
): z.infer<typeof mealNutrientTotalsResultSchema> {
  const omitSingleDay = options.from !== undefined && options.from === options.to
  const nutrients = options.includeEmpty
    ? result.nutrients
    : result.nutrients.filter((entry) => entry.contributingMealCount > 0)
  const omittedEmptyCount = result.nutrients.length - nutrients.length
  const days = omitSingleDay
    ? undefined
    : result.days.map((day) => ({
        ...day,
        nutrients: options.includeEmpty
          ? day.nutrients
          : day.nutrients.filter((entry) => entry.contributingMealCount > 0),
      }))

  return {
    vault: result.vault,
    filters: result.filters,
    mealCount: result.mealCount,
    nutrients,
    ...(omittedEmptyCount > 0 ? { omittedEmptyCount } : {}),
    ...(days !== undefined ? { days } : {}),
  }
}

export function registerMealCommands(cli: Cli.Cli, services: VaultServices) {
  registerArtifactBackedEntityGroup(cli, {
    commandName: 'meal',
    description: 'Log consumed food or drink with a short dish name and separate descriptive note. Do not log a meal from a non-food photo or food/drink the member did not consume.',
    primaryAction: {
      name: 'add',
      description:
        'Record one meal from typed media, ingredient, nutrition, and text fields.',
      examples: [
        {
          description: 'Capture a simple meal note with one optional photo.',
          args: {},
          options: {
            note: "'Eggs, toast, and coffee.'",
            photo: './breakfast.jpg',
            vault: './vault',
          },
        },
        {
          description: 'Capture a meal with a typed ingredient and nutrition.',
          args: {},
          options: {
            ingredient: ["'rolled oats'"],
            nutritionCalories: 390,
            nutritionProteinGrams: 15,
            nutritionCarbsGrams: 56,
            nutritionFatGrams: 11,
            nutritionFiberGrams: 12,
            nutritionSource: 'estimated',
            vault: './vault',
          },
        },
      ],
      hint:
        'Supply --name for the short dish name and --note for description, portions, places, and uncertainty. Do not log non-food photos or food/drink that was not consumed. Use typed flags for ordinary meal logs; add --with-daily-totals when preparing a daily nutrition card to save and read fresh totals/goal context in one call. The save result is authoritative. Reuse dailyTotals.data when available; a non-null dailyTotals.totalsOnlyCard is the complete no-goals card for that day. If unavailable, retry only meal totals, never the save. Use meal import-json --input @meal.json or meal import-json --input - for a structured payload; explicit flags override payload fields.',
      args: z.object({}),
      options: mealAddTypedOptionShape,
      output: mealAddWithDailyTotalsResultSchema,
      async run({ options, requestId }) {
        return runMealAdd(options, services, typeof requestId === 'string' ? requestId : null)
      },
    },
    show: {
      description: 'Show one meal by meal id.',
      argName: 'id',
      argSchema: mealLookupSchema,
      output: recordShowResultSchema,
      async run(input) {
        return projectRecordShowResult(await showMealRecord(input.vault, input.id))
      },
    },
    list: {
      description: 'List meal events with optional date bounds.',
      limitOption: commonListLimitOptionSchema,
      output: recordListResultSchema,
      async run(input) {
        return projectRecordListResult(await listMealRecords({
          vault: input.vault,
          from: input.from,
          limit: input.limit,
          to: input.to,
        }))
      },
    },
    manifest: {
      description: 'Show the immutable raw import manifest for a meal.',
      argName: 'id',
      argSchema: mealLookupSchema,
      output: rawImportManifestResultSchema,
      async run(input) {
        return showMealManifest(input.vault, input.id)
      },
    },
    additionalCommands: [
      {
        name: 'closeout-work',
        args: z.object({}),
        description:
          'List same-occurrence retries, then the oldest automatic-capture meals that still retain photos.',
        hint:
          'Use this bounded oldest-first queue for automatic meal closeout; mark each pending photo reviewed with meal remove-photo after enrichment.',
        options: {
          limit: commonListLimitOptionSchema,
          occurrenceAt: isoTimestampSchema
            .describe('Scheduled occurrence instant used to include same-occurrence removal revisions.'),
          to: localDateSchema
            .optional()
            .describe('Optional inclusive latest capture date in YYYY-MM-DD form.'),
        },
        output: listResultSchema,
        async run({ options }) {
          return listAutomaticMealPhotoCloseoutWorkRecords({
            limit: typeof options.limit === 'number'
              ? options.limit
              : undefined,
            occurrenceAt: String(options.occurrenceAt),
            to: typeof options.to === 'string' ? options.to : undefined,
            vault: String(options.vault ?? ''),
          })
        },
      },
      {
        name: 'import-json',
        args: z.object({}),
        description:
          'Import one meal from a structured JSON payload file or stdin.',
        examples: [
          {
            description: 'Import a meal payload with nested nutrition provenance from disk.',
            args: {},
            options: {
              input: '@meal.json',
              vault: './vault',
            },
          },
        ],
        hint:
          `--input accepts @file.json or - for stdin. ${mealInputPayloadShapeDescription} Explicit flags remain available on this escape hatch to override payload fields during migration/import.`,
        options: {
          input: inputFileOptionSchema.describe(
            `Structured meal payload in @file.json form or - for stdin. ${mealInputPayloadShapeDescription}`,
          ),
          ...mealAddTypedOptionShape,
        },
        output: mealAddWithDailyTotalsResultSchema,
        async run({ options, requestId }) {
          return runMealAdd(
            options,
            services,
            typeof requestId === 'string' ? requestId : null,
            typeof options.input === 'string' ? options.input : undefined,
          )
        },
      },
      {
        name: 'totals',
        args: z.object({}),
        description:
          'Show calorie and macro totals from meal nutrition over an optional date range.',
        hint:
          'Use `meal totals --from YYYY-MM-DD --to YYYY-MM-DD` when you need practical calories/protein/carbs/fat/fiber totals without a broader reporting layer.',
        options: {
          resolveGoals: z.boolean().optional().describe('Resolve applicable nutrition goal points with conflicts and provenance. Requires identical explicit from/to dates; read-only and never approves suitability or activates proposals.'),
          from: localDateSchema
            .optional()
            .describe('Optional inclusive lower date bound in YYYY-MM-DD form.'),
          to: localDateSchema
            .optional()
            .describe('Optional inclusive upper date bound in YYYY-MM-DD form.'),
        },
        output: mealNutritionTotalsResultSchema,
        async run({ options, requestId }) {
          const from = typeof options.from === 'string' ? options.from : undefined
          const to = typeof options.to === 'string' ? options.to : undefined
          assertOrderedDateRange(from, to)
          if (options.resolveGoals === true && (!from || from !== to)) {
            throw new VaultCliError('invalid_payload', 'Goal resolution requires identical explicit from and to dates.', {
              hint: 'Pass --from YYYY-MM-DD --to the same date with --resolve-goals.',
              retryable: false,
              stage: 'validation',
            })
          }
          const rawTotals = await services.query.showMealNutritionTotals({
            vault: String(options.vault ?? ''),
            requestId: typeof requestId === 'string' ? requestId : null,
            from,
            to,
            resolveGoals: options.resolveGoals === true,
          })
          return projectMealNutritionTotalsResult(rawTotals, { from, to })
        },
      },
      {
        name: 'nutrients',
        args: z.object({}),
        description:
          'Show water, vitamin, and mineral totals from meal nutrition over an optional date range.',
        hint:
          'Use `meal nutrients --from YYYY-MM-DD --to YYYY-MM-DD` for connected or saved meal nutrients. Nutrients with zero contributing meals are omitted by default (pass --include-empty to list all 29). Single-day reads omit the duplicate days array. ContributingMealCount smaller than mealCount means the nutrient is present on only part of the meal set. This read does not include source-app daily targets, percentages, or deficiency conclusions.',
        options: {
          from: localDateSchema
            .optional()
            .describe('Optional inclusive lower date bound in YYYY-MM-DD form.'),
          to: localDateSchema
            .optional()
            .describe('Optional inclusive upper date bound in YYYY-MM-DD form.'),
          includeEmpty: z
            .boolean()
            .default(false)
            .describe('Include nutrients with zero contributing meals (null totals).'),
        },
        output: mealNutrientTotalsResultSchema,
        async run({ options, requestId }) {
          const from = typeof options.from === 'string' ? options.from : undefined
          const to = typeof options.to === 'string' ? options.to : undefined
          assertOrderedDateRange(from, to)
          const rawNutrients = await services.query.showMealNutrientTotals({
            vault: String(options.vault ?? ''),
            requestId: typeof requestId === 'string' ? requestId : null,
            from,
            to,
          })
          return projectMealNutrientTotalsResult(rawNutrients, {
            from,
            to,
            includeEmpty: options.includeEmpty === true,
          })
        },
      },
      {
        name: 'remove-photo',
        args: z.object({
          id: mealLookupSchema.describe('Automatic-capture meal id (`meal_*`).'),
        }),
        description:
          'Complete photo review for one automatic-capture meal. Full photos follow 90-day retention; private thumbnails remain with the meal.',
        hint:
          'Use only after inspecting the automatic meal photo and saving any supported ingredients or nutrition. The operation is idempotent and rejects ordinary meal photos.',
        options: {},
        output: showResultSchema,
        async run({ args, options }) {
          return removeAutomaticMealPhotoRecord({
            vault: String(options.vault ?? ''),
            lookup: String(args.id ?? ''),
          })
        },
      },
      createEventBackedEntityEditCommandConfig({
        arg: {
          name: 'id',
          schema: mealLookupSchema,
        },
        description:
          'Edit one meal event from typed fields.',
        options: {
          name: mealNameSchema.optional(),
          timeZone: timeZoneSchema
            .optional()
            .describe('Replace the explicit IANA time zone, such as America/New_York.'),
          ingredient: mealIngredientsSchema
            .describe('Replace saved ingredients. Repeat --ingredient for each item.'),
          nutritionCalories: z.number().nonnegative().optional().describe('Replace meal calorie total.'),
          nutritionProteinGrams: z.number().nonnegative().optional().describe('Replace meal protein grams.'),
          nutritionCarbsGrams: z.number().nonnegative().optional().describe('Replace meal carbohydrate grams.'),
          nutritionFatGrams: z.number().nonnegative().optional().describe('Replace meal fat grams.'),
          nutritionFiberGrams: z.number().nonnegative().optional().describe('Replace meal fiber grams.'),
          nutritionSource: nutritionProvenanceSourceSchema.optional().describe('Replace meal nutrition provenance source.'),
          nutritionConfidence: nutritionConfidenceLevelSchema.optional().describe('Replace meal nutrition provenance confidence.'),
          nutritionSourceDetail: z.string().trim().min(1).max(240).optional().describe('Replace meal nutrition provenance detail.'),
          clearIngredients: z.boolean().optional().describe('Clear saved ingredients.'),
          clearNutrition: z.boolean().optional().describe('Clear saved nutrition totals and provenance.'),
        },
        buildPatch(options) {
          const set: string[] = []
          const clear: string[] = []
          appendTypedSet(set, 'title', validateMealName(stringOption(options.name)))
          appendTypedSet(set, 'ingredients', stringArrayOption(options.ingredient))
          appendTypedSet(set, 'nutrition.totals.calories', numberOption(options.nutritionCalories))
          appendTypedSet(set, 'nutrition.totals.proteinGrams', numberOption(options.nutritionProteinGrams))
          appendTypedSet(set, 'nutrition.totals.carbsGrams', numberOption(options.nutritionCarbsGrams))
          appendTypedSet(set, 'nutrition.totals.fatGrams', numberOption(options.nutritionFatGrams))
          appendTypedSet(set, 'nutrition.totals.fiberGrams', numberOption(options.nutritionFiberGrams))
          appendTypedSet(set, 'nutrition.provenance.source', nutritionSourceOption(options.nutritionSource))
          appendTypedSet(set, 'nutrition.provenance.confidence', nutritionConfidenceOption(options.nutritionConfidence))
          appendTypedSet(set, 'nutrition.provenance.sourceDetail', stringOption(options.nutritionSourceDetail))
          appendTypedClear(clear, 'ingredients', options.clearIngredients === true)
          appendTypedClear(clear, 'nutrition', options.clearNutrition === true)
          return {
            set: emptyToUndefined(set),
            clear: emptyToUndefined(clear),
          }
        },
        run(input) {
          return editMealRecord({
            vault: input.vault,
            lookup: input.lookup,
            set: input.set,
            clear: input.clear,
            dayKeyPolicy: input.dayKeyPolicy,
          })
        },
      }),
      createEntityDeleteCommandConfig({
        arg: {
          name: 'id',
          schema: mealLookupSchema,
        },
        description:
          'Delete one meal event while retaining any immutable raw artifacts and manifest files.',
        run(input) {
          return deleteMealRecord({
            vault: input.vault,
            lookup: input.lookup,
          })
        },
      }),
    ],
  })
}

import {
  eventSourceSchema,
  mealNutritionSchema,
} from '@murphai/contracts/zod'
import { isValidIanaTimeZone } from '@murphai/contracts/time'
import { ALL_QUERY_ENTITY_FAMILIES } from '@murphai/query/entity-families'
import * as z from '@murphai/contracts/zod-runtime'
import { isoTimestampSchema, pathSchema } from './primitive-schemas.js'

export { isoTimestampSchema, pathSchema }

export const VAULT_CLI_BATCH_RESULT_SCHEMA = 'murph.vault-cli.batch-result.v1'
export const VAULT_CLI_BATCH_MAX_COMMANDS = 50

function describeQueryRecordTypes(values: readonly string[]): string {
  return `Optional query record families. Repeat --record-type for multiple values: ${values.join(', ')}.`
}

const queryRecordTypeValues = ALL_QUERY_ENTITY_FAMILIES
const queryRecordTypeDescription = describeQueryRecordTypes(queryRecordTypeValues)

export const localDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u, 'Expected a calendar date in YYYY-MM-DD form.')
  .refine(
    (value) => {
      const parsed = new Date(`${value}T00:00:00.000Z`)
      return Number.isFinite(parsed.getTime())
        && parsed.toISOString().slice(0, 10) === value
    },
    'Expected a real calendar date in YYYY-MM-DD form.',
  )
  .describe('Calendar date in YYYY-MM-DD form.')

export const occurredAtOptionSchema = z
  .union([isoTimestampSchema, localDateSchema])
  .describe(
    'Occurrence timestamp in ISO 8601 format with an explicit UTC offset, or a calendar date in YYYY-MM-DD form.',
  )

export const timeZoneSchema = z
  .string()
  .min(3)
  .refine((value) => isValidIanaTimeZone(value), 'Expected a valid IANA timezone.')
  .describe('IANA timezone such as Australia/Melbourne.')

export const slugSchema = z
  .string()
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u,
    'Expected a lowercase kebab-case slug.',
  )
  .describe('Stable lowercase kebab-case identifier.')

const vaultCliBatchCommandErrorStageSchema = z.enum([
  'authorization',
  'command',
  'configuration',
  'conflict',
  'filesystem',
  'integrity',
  'persistence',
  'protocol_family_graph',
  'protocol_index',
  'protocol_run_specs',
  'query_source',
  'read',
  'render',
  'response',
  'transport',
  'validation',
  'write',
])

const vaultCliBatchPublicFieldPathSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^(?:\$|(?:[A-Za-z_][A-Za-z0-9_-]*|\d+)(?:\.(?:[A-Za-z_][A-Za-z0-9_-]*|\d+))*)$/u)

export const vaultCliBatchCommandErrorSchema = z.object({
  code: z.string().min(1).max(96).regex(/^[A-Za-z0-9_.:-]+$/u).optional(),
  message: z.string().min(1).max(640),
  retryable: z.boolean().optional(),
  exitCode: z.number().int().positive().optional(),
  hint: z.string().min(1).max(320).optional(),
  stage: vaultCliBatchCommandErrorStageSchema.optional(),
  fieldErrors: z.array(z.object({
    code: z.string().min(1).max(96).regex(/^[A-Za-z0-9_.:-]+$/u).optional(),
    expected: z.string().max(32).optional(),
    message: z.string().min(1).max(240),
    missing: z.boolean().optional(),
    path: vaultCliBatchPublicFieldPathSchema,
    received: z.enum(['missing', 'invalid']).optional(),
  }).strict()).max(13).optional(),
}).strict()

export const vaultCliBatchCommandResultEnvelopeSchema = z.object({
  index: z.number().int().nonnegative(),
  argv: z.array(z.string().min(1)),
  durationMs: z.number().int().nonnegative(),
  ok: z.boolean(),
  outputBytes: z.number().int().nonnegative().describe(
    'UTF-8 byte length of captured child stdout before compact mode may clear stdout.',
  ),
  outputChars: z.number().int().nonnegative().describe(
    'Legacy UTF-16 code-unit length of captured child stdout before compact mode may clear stdout.',
  ),
  stdout: z.string().optional(),
  data: z.unknown().optional(),
  error: vaultCliBatchCommandErrorSchema.optional(),
})

export const vaultCliBatchCommandResultSchema =
  vaultCliBatchCommandResultEnvelopeSchema.strict()

export const vaultCliBatchResultEnvelopeSchema = z.object({
  schema: z.literal(VAULT_CLI_BATCH_RESULT_SCHEMA),
  // vault-cli no longer echoes the vault root; readers still accept older output.
  vault: pathSchema.optional(),
  count: z.number().int().nonnegative(),
  requested: z.number().int().nonnegative().optional().describe(
    'Number of child commands requested by the caller.',
  ),
  executed: z.number().int().nonnegative().optional().describe(
    'Number of child commands executed before the batch finished or stopped early.',
  ),
  succeeded: z.number().int().nonnegative().optional().describe(
    'Number of executed child commands that succeeded.',
  ),
  stoppedEarly: z.boolean().optional().describe(
    'Whether stopOnError prevented at least one requested child command from executing.',
  ),
  failed: z.number().int().nonnegative(),
  commands: z
    .array(vaultCliBatchCommandResultEnvelopeSchema)
    .min(1)
    .max(VAULT_CLI_BATCH_MAX_COMMANDS),
})

export const vaultCliBatchResultSchema = vaultCliBatchResultEnvelopeSchema
  .extend({
    commands: z
      .array(vaultCliBatchCommandResultSchema)
      .min(1)
      .max(VAULT_CLI_BATCH_MAX_COMMANDS),
  })
  .strict()
  .superRefine((result, context) => {
    if (result.count !== result.commands.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Batch count must equal the number of command results.',
        path: ['count'],
      })
    }
    if (
      result.executed !== undefined &&
      result.executed !== result.commands.length
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Batch executed must equal the number of command results.',
        path: ['executed'],
      })
    }
    if (
      result.requested !== undefined &&
      result.requested < result.commands.length
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Batch requested must not be less than executed commands.',
        path: ['requested'],
      })
    }
    if (
      result.succeeded !== undefined &&
      result.succeeded !== result.commands.filter((command) => command.ok).length
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Batch succeeded must equal the successful command results.',
        path: ['succeeded'],
      })
    }
    if (
      result.stoppedEarly !== undefined &&
      result.requested !== undefined &&
      result.stoppedEarly !== (result.requested > result.commands.length)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Batch stoppedEarly must reflect unexecuted requested commands.',
        path: ['stoppedEarly'],
      })
    }
    if (
      result.failed !==
      result.commands.filter((command) => !command.ok).length
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Batch failed count must equal the failed command results.',
        path: ['failed'],
      })
    }
    for (const [index, command] of result.commands.entries()) {
      if (command.index !== index) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Batch command indexes must be contiguous and ordered.',
          path: ['commands', index, 'index'],
        })
      }
    }
  })

export const requestIdSchema = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('Optional caller-supplied request id for audit correlation.')

export const baseCommandOptionsSchema = z.object({
  vault: pathSchema.describe('Vault root to operate against.'),
  requestId: requestIdSchema,
})

export const vaultInitResultSchema = z.object({
  vault: pathSchema,
  created: z.boolean(),
  directories: z.array(pathSchema),
  files: z.array(pathSchema),
})

export const validationIssueSchema = z.object({
  code: z.string().min(1),
  path: z.string().min(1),
  message: z.string().min(1),
  severity: z.enum(['error', 'warning']),
})

export const vaultValidateResultSchema = z.object({
  vault: pathSchema,
  valid: z.boolean(),
  issues: z.array(validationIssueSchema),
})

export const documentImportResultSchema = z.object({
  created: z.boolean(),
  vault: pathSchema,
  sourceFile: pathSchema,
  rawFile: pathSchema,
  manifestFile: pathSchema,
  documentId: z.string().min(1),
  eventId: z.string().min(1),
  lookupId: z.string().min(1),
})

export const mealAddResultSchema = z.object({
  name: z.string().nullable(),
  vault: pathSchema,
  mealId: z.string().min(1),
  eventId: z.string().min(1),
  lookupId: z.string().min(1),
  occurredAt: isoTimestampSchema.nullable(),
  photoPath: pathSchema.nullable().optional(),
  audioPath: pathSchema.nullable().optional(),
  manifestFile: pathSchema,
  note: z.string().nullable(),
  source: eventSourceSchema.nullable(),
  ingredients: z.array(z.string().min(1)).nullable(),
  nutrition: mealNutritionSchema.nullable(),
})

const workoutSetResultSchema = z.object({
  order: z.number().int().positive(),
  type: z.enum(['normal', 'warmup', 'dropset', 'failure']).optional(),
  reps: z.number().int().nonnegative().optional(),
  weight: z.number().nonnegative().optional(),
  weightUnit: z.enum(['lb', 'kg']).optional(),
  durationSeconds: z.number().int().nonnegative().optional(),
  distanceMeters: z.number().nonnegative().optional(),
  rpe: z.number().min(0).max(10).optional(),
  bodyweightKg: z.number().nonnegative().optional(),
  assistanceKg: z.number().nonnegative().optional(),
  addedWeightKg: z.number().nonnegative().optional(),
})

const storedMediaResultSchema = z.object({
  kind: z.enum(['photo', 'video', 'gif', 'image', 'other']),
  relativePath: pathSchema,
  mediaType: z.string().min(1).optional(),
  caption: z.string().min(1).optional(),
})

const bodyMeasurementEntryResultSchema = z.object({
  type: z.enum([
    'weight',
    'body_fat_pct',
    'waist',
    'neck',
    'shoulders',
    'chest',
    'biceps',
    'forearms',
    'abdomen',
    'hips',
    'thighs',
    'calves',
  ]),
  value: z.number().nonnegative(),
  unit: z.enum(['lb', 'kg', 'percent', 'cm', 'in']),
  note: z.string().min(1).optional(),
})

const measurementQualifierValueResultSchema = z.union([
  z.string().min(1),
  z.number(),
  z.boolean(),
])

export const measurementEntryResultSchema = z.object({
  metric: slugSchema,
  value: z.number(),
  unit: z.string().min(1),
  qualifiers: z.record(z.string().min(1), measurementQualifierValueResultSchema).optional(),
  note: z.string().min(1).optional(),
})

export const workoutUnitPreferenceValuesResultSchema = z.object({
  weight: z.enum(['lb', 'kg']).nullable(),
  bodyMeasurement: z.enum(['cm', 'in']).nullable(),
})

const workoutExerciseResultSchema = z.object({
  name: z.string().min(1),
  sourceExerciseId: z.string().min(1).optional(),
  order: z.number().int().positive(),
  groupId: z.string().min(1).optional(),
  mode: z
    .enum([
      'weight_reps',
      'bodyweight',
      'assisted_bodyweight',
      'weighted_bodyweight',
      'duration',
      'cardio',
    ])
    .optional(),
  unitOverride: z.enum(['lb', 'kg']).optional(),
  note: z.string().min(1).optional(),
  memberRepsPerSet: z.number().int().min(1).max(999).nullable().optional(),
  setPlanIsFinite: z.boolean().optional(),
  sets: z.array(workoutSetResultSchema).min(1).max(150),
})

const workoutSessionMetricsResultSchema = z.object({
  activeCalories: z.number().nonnegative().optional(),
  totalCalories: z.number().nonnegative().optional(),
  averageHeartRate: z.number().nonnegative().optional(),
  maxHeartRate: z.number().nonnegative().optional(),
  hrv: z.number().nonnegative().optional(),
  workoutStrain: z.number().nonnegative().optional(),
  percentRecorded: z.number().nonnegative().optional(),
  totalElevationGainMeters: z.number().nonnegative().optional(),
  altitudeChangeMeters: z.number().optional(),
  averageSpeedMps: z.number().nonnegative().optional(),
  maxSpeedMps: z.number().nonnegative().optional(),
})

const workoutSessionResultSchema = z.object({
  sourceApp: z.string().min(1).optional(),
  sourceWorkoutId: z.string().min(1).optional(),
  startedAt: isoTimestampSchema.optional(),
  endedAt: isoTimestampSchema.optional(),
  routineId: z.string().min(1).optional(),
  routineName: z.string().min(1).optional(),
  sessionNote: z.string().min(1).optional(),
  metrics: workoutSessionMetricsResultSchema.optional(),
  media: z.array(storedMediaResultSchema).max(10).optional(),
  exercises: z.array(workoutExerciseResultSchema).max(100),
})

const workoutTemplateSetResultSchema = z.object({
  order: z.number().int().positive(),
  type: z.enum(['normal', 'warmup', 'dropset', 'failure']).optional(),
  targetReps: z.number().int().nonnegative().optional(),
  targetWeight: z.number().nonnegative().optional(),
  targetWeightUnit: z.enum(['lb', 'kg']).optional(),
  targetDurationSeconds: z.number().int().nonnegative().optional(),
  targetDistanceMeters: z.number().nonnegative().optional(),
  targetRpe: z.number().min(0).max(10).optional(),
})

const workoutTemplateExerciseResultSchema = z.object({
  name: z.string().min(1),
  sourceExerciseId: z.string().min(1).optional(),
  order: z.number().int().positive(),
  groupId: z.string().min(1).optional(),
  mode: z
    .enum([
      'weight_reps',
      'bodyweight',
      'assisted_bodyweight',
      'weighted_bodyweight',
      'duration',
      'cardio',
    ])
    .optional(),
  unitOverride: z.enum(['lb', 'kg']).optional(),
  note: z.string().min(1).optional(),
  plannedSets: z.array(workoutTemplateSetResultSchema).min(1).max(150),
})

export const workoutTemplateResultSchema = z.object({
  routineNote: z.string().min(1).optional(),
  exercises: z.array(workoutTemplateExerciseResultSchema).min(1).max(100),
})

const exerciseCatalogKindResultSchema = z.enum([
  'exercise',
  'stretch',
  'mobility',
  'breathing',
])

const exerciseCatalogEnvironmentResultSchema = z.enum(['at_home', 'gym'])

const exerciseCatalogLevelResultSchema = z.enum([
  'beginner',
  'intermediate',
  'advanced',
])

const exerciseCatalogCommonnessResultSchema = z.enum([
  'very_common',
  'common',
  'variant',
])

const exerciseCatalogSummaryResultSchema = z.object({
  id: z.string().min(1),
  slug: slugSchema,
  name: z.string().min(1),
  kind: exerciseCatalogKindResultSchema,
  environment: z.array(exerciseCatalogEnvironmentResultSchema),
  category: z.string().min(1),
  targets: z.array(z.string().min(1)),
  level: exerciseCatalogLevelResultSchema,
  equipment: z.array(z.string().min(1)),
  position: z.string().min(1).nullable(),
  modality: z.string().min(1),
  commonness: exerciseCatalogCommonnessResultSchema,
  description: z.string().min(1),
})

const exerciseCatalogImageResultSchema = z.object({
  url: z.string().url(),
  step: z.string().min(1),
  alt: z.string().min(1),
})

const exerciseCatalogItemResultSchema = exerciseCatalogSummaryResultSchema.extend({
  sourceIds: z.array(z.number().int().positive()),
  steps: z.array(z.string().min(1)),
  tips: z.array(z.string().min(1)),
  images: z.array(exerciseCatalogImageResultSchema),
})

const exerciseCatalogSourceResultSchema = z.object({
  id: z.number().int().positive(),
  url: z.string().url(),
})

const exerciseCatalogFiltersResultSchema = z.object({
  query: z.string().min(1).nullable(),
  kind: z.array(exerciseCatalogKindResultSchema),
  environment: z.array(exerciseCatalogEnvironmentResultSchema),
  category: z.array(z.string().min(1)),
  target: z.array(z.string().min(1)),
  level: z.array(exerciseCatalogLevelResultSchema),
  equipment: z.array(z.string().min(1)),
  position: z.array(z.string().min(1)),
  modality: z.array(z.string().min(1)),
  commonness: z.array(exerciseCatalogCommonnessResultSchema),
  limit: z.number().int().positive().max(500),
})

export const exerciseListResultSchema = z.object({
  catalogHash: z.string().min(1),
  filters: exerciseCatalogFiltersResultSchema,
  total: z.number().int().nonnegative(),
  items: z.array(exerciseCatalogSummaryResultSchema),
})

export const exerciseShowResultSchema = z.object({
  catalogHash: z.string().min(1),
  lookup: z.string().min(1),
  item: exerciseCatalogItemResultSchema,
  sources: z.array(exerciseCatalogSourceResultSchema),
})

export const exerciseFacetsResultSchema = z.object({
  catalogHash: z.string().min(1),
  facets: z.object({
    kinds: z.array(exerciseCatalogKindResultSchema),
    environments: z.array(exerciseCatalogEnvironmentResultSchema),
    categories: z.array(z.string().min(1)),
    targets: z.array(z.string().min(1)),
    levels: z.array(exerciseCatalogLevelResultSchema),
    equipment: z.array(z.string().min(1)),
    positions: z.array(z.string().min(1)),
    modalities: z.array(z.string().min(1)),
    commonness: z.array(exerciseCatalogCommonnessResultSchema),
  }),
})

export const workoutAddResultSchema = z.object({
  vault: pathSchema,
  eventId: z.string().min(1),
  lookupId: z.string().min(1),
  ledgerFile: pathSchema,
  created: z.boolean(),
  occurredAt: isoTimestampSchema,
  kind: z.literal('activity_session'),
  title: z.string().min(1),
  activityType: z.string().min(1),
  durationMinutes: z.number().int().positive().optional(),
  distanceKm: z.number().nonnegative().nullable(),
  workout: workoutSessionResultSchema.nullable(),
  note: z.string().min(1).nullable(),
})

export const captureResultItemSchema = z.object({
  vault: pathSchema,
  eventId: z.string().min(1),
  lookupId: z.string().min(1),
  stableLookupId: slugSchema.nullable(),
  ledgerFile: pathSchema,
  created: z.boolean(),
  occurredAt: isoTimestampSchema,
  kind: z.literal('capture'),
  title: z.string().min(1),
  label: slugSchema.nullable(),
  bodySite: z.string().min(1).nullable(),
  collection: slugSchema.nullable(),
  tags: z.array(slugSchema),
  media: z.array(storedMediaResultSchema).min(1),
  manifestFile: pathSchema.nullable(),
  note: z.string().min(1).nullable(),
})

export const captureAddResultSchema = z.object({
  vault: pathSchema,
  addedCount: z.number().int().positive(),
  captures: z.array(captureResultItemSchema).min(1),
})

export const measurementAddResultSchema = z.object({
  vault: pathSchema,
  eventId: z.string().min(1),
  lookupId: z.string().min(1),
  ledgerFile: pathSchema,
  created: z.boolean(),
  occurredAt: isoTimestampSchema,
  kind: z.literal('measurement'),
  title: z.string().min(1),
  measurements: z.array(measurementEntryResultSchema).min(1).max(25),
  media: z.array(storedMediaResultSchema).max(10),
  manifestFile: pathSchema.nullable(),
  note: z.string().min(1).nullable(),
})

export const workoutMeasurementAddResultSchema = measurementAddResultSchema

export const workoutUnitPreferencesResultSchema = z.object({
  vault: pathSchema,
  preferencesPath: pathSchema,
  updated: z.boolean(),
  recordedAt: isoTimestampSchema.nullable(),
  unitPreferences: workoutUnitPreferenceValuesResultSchema,
})

export const workoutCapturePreferencesResultSchema = z.object({
  vault: pathSchema,
  preferencesPath: pathSchema,
  updated: z.boolean(),
  recordedAt: isoTimestampSchema.nullable(),
  captureDefaults: z.object({
    durationMinutes: z.number().int().positive().max(24 * 60).nullable(),
  }),
})

export const workoutImportInspectResultSchema = z.object({
  vault: pathSchema,
  sourceFile: pathSchema,
  source: z.string().min(1),
  detectedSource: z.string().min(1).nullable(),
  delimiter: z.string().min(1),
  timeZone: timeZoneSchema,
  weightUnit: z.enum(['lb', 'kg']).nullable(),
  distanceUnit: z.enum(['m', 'km', 'mi']).nullable(),
  rowCount: z.number().int().nonnegative(),
  repairedRowCount: z.number().int().nonnegative(),
  ignoredRowCount: z.number().int().nonnegative(),
  skippedRowCount: z.number().int().nonnegative(),
  skipReasons: z.array(z.object({
    reason: z.string().min(1),
    count: z.number().int().positive(),
  })).max(20),
  estimatedWorkouts: z.number().int().nonnegative(),
  requiresWeightUnit: z.boolean(),
  requiresDistanceUnit: z.boolean(),
  importable: z.boolean(),
  warnings: z.array(z.string()).max(12),
})

export const workoutImportCsvResultSchema = z.object({
  vault: pathSchema,
  sourceFile: pathSchema,
  rawFile: pathSchema.nullable(),
  manifestFile: pathSchema.nullable(),
  rawStored: z.boolean(),
  source: z.string().min(1),
  timeZone: timeZoneSchema,
  weightUnit: z.enum(['lb', 'kg']).nullable(),
  distanceUnit: z.enum(['m', 'km', 'mi']).nullable(),
  parsedWorkoutCount: z.number().int().nonnegative(),
  receivedCount: z.number().int().nonnegative(),
  importedCount: z.number().int().nonnegative(),
  createdCount: z.number().int().nonnegative(),
  skippedExistingCount: z.number().int().nonnegative(),
  supersededCount: z.number().int().nonnegative(),
  repairedRowCount: z.number().int().nonnegative(),
  ignoredRowCount: z.number().int().nonnegative(),
  skippedRowCount: z.number().int().nonnegative(),
  rawOnly: z.boolean(),
  lookupIds: z.array(z.string().min(1)).max(10),
  lookupIdsTruncated: z.boolean(),
  ledgerFiles: z.array(pathSchema).max(10),
  ledgerFilesTruncated: z.boolean(),
  warnings: z.array(z.string()).max(12),
})

export const workoutFormatSaveResultSchema = z.object({
  vault: pathSchema,
  name: z.string().min(1),
  slug: slugSchema,
  path: pathSchema,
  created: z.boolean(),
})

export const interventionAddResultSchema = z.object({
  vault: pathSchema,
  eventId: z.string().min(1),
  lookupId: z.string().min(1),
  ledgerFile: pathSchema,
  created: z.boolean(),
  occurredAt: isoTimestampSchema,
  kind: z.literal('intervention_session'),
  title: z.string().min(1),
  interventionType: z.string().min(1),
  durationMinutes: z.number().int().positive().nullable(),
  regimenId: z.string().min(1).nullable(),
  experimentId: z.string().min(1).nullable(),
  experimentSlug: slugSchema.nullable(),
  experimentLinkMode: z.enum(['auto', 'explicit']).nullable(),
  note: z.string().min(1),
})

export const samplesImportCsvResultSchema = z.object({
  vault: pathSchema,
  sourceFile: pathSchema,
  timeZone: timeZoneSchema,
  tsColumn: z.string().min(1),
  importedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  lookupIds: z.array(z.string().min(1)).min(1),
  ledgerFiles: z.array(pathSchema).min(1),
  streams: z.array(z.string().min(1)).min(1),
  imports: z.array(
    z.object({
      stream: z.string().min(1),
      unit: z.string().min(1),
      timeZone: timeZoneSchema,
      tsColumn: z.string().min(1),
      valueColumn: z.string().min(1),
      importedCount: z.number().int().nonnegative(),
      skippedCount: z.number().int().nonnegative(),
      skipReasons: z.array(
        z.object({
          count: z.number().int().positive(),
          reason: z.string().min(1),
        }),
      ),
      transformId: z.string().min(1).nullable(),
      manifestFile: pathSchema.nullable(),
      lookupIds: z.array(z.string().min(1)),
      ledgerFiles: z.array(pathSchema),
    }),
  ).min(1),
  inferred: z.object({
    timeZone: timeZoneSchema,
    tsColumn: z.string().min(1),
    metadataColumns: z.array(z.string().min(1)),
    imports: z.array(
      z.object({
        stream: z.string().min(1),
        valueColumn: z.string().min(1),
      }),
    ).min(1),
  }),
})

const sampleSkipReasonSchema = z.object({
  count: z.number().int().positive(),
  reason: z.string().min(1),
})

const sampleWindowGapSchema = z.object({
  from: isoTimestampSchema,
  to: isoTimestampSchema,
  durationSeconds: z.number().nonnegative(),
})

const sampleThresholdSummarySchema = z.object({
  below: z.number(),
  sampleCount: z.number().int().nonnegative(),
  durationSeconds: z.number().nonnegative(),
  runCount: z.number().int().nonnegative(),
  clusterCount: z.number().int().nonnegative(),
  longestRunSeconds: z.number().nonnegative(),
})

export const sampleWindowSummarySchema = z.object({
  stream: z.string().min(1),
  unit: z.string().min(1).nullable(),
  from: isoTimestampSchema.nullable(),
  to: isoTimestampSchema.nullable(),
  sampleCount: z.number().int().nonnegative(),
  numericSampleCount: z.number().int().nonnegative(),
  firstSampleAt: isoTimestampSchema.nullable(),
  lastSampleAt: isoTimestampSchema.nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  sampleIntervalSeconds: z.number().positive().nullable(),
  minValue: z.number().nullable(),
  maxValue: z.number().nullable(),
  averageValue: z.number().nullable(),
  thresholds: z.array(sampleThresholdSummarySchema),
  gaps: z.array(sampleWindowGapSchema),
  warnings: z.array(z.string().min(1)),
})

export const samplesSummarizeResultSchema = z.object({
  vault: pathSchema,
  summary: sampleWindowSummarySchema,
})

export const samplesCsvProfileResultSchema = z.object({
  vault: pathSchema,
  sourceFile: pathSchema,
  vaultRoot: pathSchema.optional(),
  sourcePath: pathSchema,
  sourceFileName: z.string().min(1),
  file: z.object({
    kind: z.literal('csv'),
    fileName: z.string().min(1),
    byteSize: z.number().int().nonnegative(),
    delimiter: z.string().min(1),
    rowCount: z.number().int().nonnegative(),
    dataRowCount: z.number().int().nonnegative(),
    blankRowCount: z.number().int().nonnegative(),
  }),
  columns: z.array(z.object({
    name: z.string(),
    index: z.number().int().nonnegative(),
    role: z.enum(['timestamp', 'sample_value', 'metadata', 'ignored']),
    stream: z.string().min(1).optional(),
    unit: z.string().min(1).optional(),
  })),
  time: z.object({
    timeZone: timeZoneSchema,
    timestampColumn: z.string().min(1),
    firstRecordedAt: isoTimestampSchema.nullable(),
    lastRecordedAt: isoTimestampSchema.nullable(),
    sampleIntervalSeconds: z.number().positive().nullable(),
    gapCount: z.number().int().nonnegative(),
    gaps: z.array(sampleWindowGapSchema),
  }),
  series: z.array(z.object({
    stream: z.string().min(1),
    unit: z.string().min(1),
    valueColumn: z.string().min(1),
    importableCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    skipReasons: z.array(sampleSkipReasonSchema),
    minValue: z.number().nullable(),
    maxValue: z.number().nullable(),
    averageValue: z.number().nullable(),
    confidence: z.number().min(0).max(1),
  })),
  sourceHints: z.array(z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    confidence: z.number().min(0).max(1),
  })),
  warnings: z.array(z.string().min(1)),
  summaries: z.array(sampleWindowSummarySchema).optional(),
})

export const experimentCreateResultSchema = z.object({
  vault: pathSchema,
  experimentId: z.string().min(1),
  lookupId: z.string().min(1),
  slug: slugSchema,
  experimentPath: pathSchema,
  created: z.boolean(),
})

export const journalEnsureResultSchema = z.object({
  vault: pathSchema,
  date: localDateSchema,
  lookupId: z.string().min(1),
  journalPath: pathSchema,
  created: z.boolean(),
})

export const entityRefSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  queryable: z.boolean(),
})

export const recordLinkRefSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  queryable: z.boolean().optional(),
})

export const readEntitySchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  title: z.string().min(1).nullable(),
  occurredAt: isoTimestampSchema.nullable(),
  path: pathSchema.nullable(),
  markdown: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  links: z.array(entityRefSchema),
})

export const savedEntitySnapshotSchema = readEntitySchema.omit({
  markdown: true,
})

export const listEntitySchema = readEntitySchema
  .omit({
    markdown: true,
  })
  .extend({
    data: z.record(z.string(), z.any()),
    excerpt: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe('Optional compact body excerpt for list summaries.'),
  })

export const showResultSchema = z.object({
  vault: pathSchema,
  entity: readEntitySchema,
})

// Record reads as the assistant sees them: absent means none, and nothing the
// entity or `data` already says is repeated. `path` is the record's own file;
// `markdown`/`excerpt` appear only when the body is not derived from `data`.
export const recordReadEntitySchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  title: z.string().min(1).optional(),
  occurredAt: isoTimestampSchema.optional(),
  path: pathSchema.optional(),
  markdown: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
  links: z.array(recordLinkRefSchema).optional(),
})

export const recordListEntitySchema = recordReadEntitySchema
  .omit({
    markdown: true,
    path: true,
  })
  .extend({
    excerpt: z
      .string()
      .min(1)
      .optional()
      .describe('Compact excerpt of a body that `data` does not already hold.'),
  })

export const recordShowResultSchema = z.object({
  vault: pathSchema,
  entity: recordReadEntitySchema,
})

export const listFilterSchema = z.object({
  recordType: z
    .array(z.string().min(1))
    .optional()
    .describe(queryRecordTypeDescription),
  kind: z
    .string()
    .min(1)
    .optional()
    .describe('Optional canonical kind filter such as meal, note, document, journal_day, or blood_test.'),
  status: z
    .string()
    .min(1)
    .optional()
    .describe('Optional status filter such as active, stopped, accepted, draft, or saved.'),
  stream: z
    .array(z.string().min(1))
    .optional()
    .describe('Optional sample stream filter. Repeat for multiple streams.'),
  experiment: slugSchema
    .optional()
    .describe('Optional experiment slug filter.'),
  from: localDateSchema
    .optional()
    .describe('Inclusive lower date bound in YYYY-MM-DD form.'),
  to: localDateSchema
    .optional()
    .describe('Inclusive upper date bound in YYYY-MM-DD form.'),
  tag: z
    .array(z.string().min(1))
    .optional()
    .describe('Optional tag filter. Repeat for multiple tags.'),
  limit: z.number().int().positive().max(200).default(10),
})

export const listItemSchema = listEntitySchema

export const workoutFormatListResultSchema = z.object({
  vault: pathSchema,
  filters: z.object({
    limit: z.number().int().positive().max(200),
  }),
  items: z.array(listEntitySchema),
  count: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).nullable(),
})

export const listResultSchema = z.object({
  vault: pathSchema,
  filters: listFilterSchema,
  items: z.array(listEntitySchema),
  count: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).nullable(),
})

export const recordListResultSchema = listResultSchema.extend({
  items: z.array(recordListEntitySchema),
})

export const deleteResultSchema = z.object({
  vault: pathSchema,
  entityId: z.string().min(1),
  lookupId: z.string().min(1),
  kind: z.string().min(1),
  deleted: z.literal(true),
  retainedPaths: z.array(pathSchema),
})

export const exportPackResultSchema = z.object({
  vault: pathSchema,
  from: localDateSchema,
  to: localDateSchema,
  experiment: slugSchema.nullable(),
  outDir: pathSchema.nullable(),
  packId: z.string().min(1),
  files: z.array(pathSchema),
})

export type BaseCommandOptions = z.infer<typeof baseCommandOptionsSchema>
export type VaultInitResult = z.infer<typeof vaultInitResultSchema>
export type VaultValidateResult = z.infer<typeof vaultValidateResultSchema>
export type DocumentImportResult = z.infer<typeof documentImportResultSchema>
export type MealAddResult = z.infer<typeof mealAddResultSchema>
export type CaptureResultItem = z.infer<typeof captureResultItemSchema>
export type CaptureAddResult = z.infer<typeof captureAddResultSchema>
export type WorkoutAddResult = z.infer<typeof workoutAddResultSchema>
export type WorkoutFormatSaveResult = z.infer<typeof workoutFormatSaveResultSchema>
export type SamplesImportCsvResult = z.infer<
  typeof samplesImportCsvResultSchema
>
export type ExperimentCreateResult = z.infer<
  typeof experimentCreateResultSchema
>
export type JournalEnsureResult = z.infer<typeof journalEnsureResultSchema>
export type ReadEntity = z.infer<typeof readEntitySchema>
export type SavedEntitySnapshot = z.infer<typeof savedEntitySnapshotSchema>
export interface ListEntity extends Omit<ReadEntity, 'markdown' | 'data'> {
  [key: string]: any
  data: any
  excerpt?: string | null
}
export type ListItem = ListEntity
export type ShowResult = z.infer<typeof showResultSchema>
export type RecordReadEntity = z.infer<typeof recordReadEntitySchema>
export type RecordListEntity = z.infer<typeof recordListEntitySchema>
export type ListFilters = z.infer<typeof listFilterSchema>
export type ListResult = z.infer<typeof listResultSchema>
export type ExportPackResult = z.infer<typeof exportPackResultSchema>

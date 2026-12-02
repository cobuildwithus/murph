import { Cli } from 'incur'
import { hasHealthCommandDescriptor, healthEntityDescriptorByCommandName } from '@murphai/vault-usecases'
import type { InboxServices } from '@murphai/inbox-services'
import type { VaultServices } from '@murphai/vault-usecases'
import type { CliVaultServices } from './device-services.js'
import { ensureCliVaultServices } from './device-services.js'
import { registerAssistantOnboardingCommands } from './commands/assistant-onboarding.js'
import { registerAuditCommands } from './commands/audit.js'
import { registerAutomationCommands } from './commands/automation.js'
import { registerBatchCommands } from './commands/batch.js'
import { captureCommandDescriptions, registerCaptureCommands } from './commands/capture.js'
import { registerCommonsCommands } from './commands/commons.js'
import {
  registerAssertionCommands,
  registerClinicalNoteCommands,
  registerDiagnosticTestCommands,
  registerSocialHistoryCommands,
  registerVitalsCommands,
} from './commands/clinical-imports.js'
import { registerDeviceCommands } from './commands/device.js'
import { registerDocumentCommands } from './commands/document.js'
import { encounterCommandDescriptions, registerEncounterCommands } from './commands/encounter.js'
import { registerEventCommands } from './commands/event.js'
import { registerExerciseCommands } from './commands/exercise.js'
import { registerExperimentCommands } from './commands/experiment.js'
import { registerInterventionCommands } from './commands/intervention.js'
import { registerExportCommands } from './commands/export.js'
import { registerAllergyCommands } from './commands/health-allergy-save.js'
import { registerBloodTestCommands } from './commands/health-blood-test-save.js'
import { registerFamilyCommands } from './commands/health-family-save.js'
import { registerConditionCommands } from './commands/health-condition-save.js'
import { registerGoalCommands } from './commands/health-goal-save.js'
import { registerGeneticsCommands } from './commands/health-genetics-save.js'
import { registerImmunizationCommands } from './commands/health-immunization-save.js'
import { registerHabitatCommands } from './commands/habitat.js'
import { registerProfileCommands } from './commands/profile.js'
import { registerIntakeCommands } from './commands/intake.js'
import { registerJournalCommands } from './commands/journal.js'
import { registerMemoryCommands } from './commands/memory.js'
import { registerMedicationCommands } from './commands/medication.js'
import { registerMealCommands } from './commands/meal.js'
import { registerMeasurementCommands } from './commands/measurement.js'
import { registerRecipeCommands } from './commands/recipe.js'
import { registerProviderCommands } from './commands/provider.js'
import { registerFoodCommands } from './commands/food.js'
import { registerRouteCommands } from './commands/route.js'
import { registerKnowledgeCommands } from './commands/knowledge.js'
import { registerReadCommands } from './commands/read.js'
import { registerProtocolCommands } from './commands/protocol.js'
import { registerSamplesCommands } from './commands/samples.js'
import { registerSearchCommands } from './commands/search.js'
import { registerScheduledLogCommands } from './commands/scheduled-log.js'
import { registerSupplementCommands } from './commands/supplement.js'
import { registerVaultCommands } from './commands/vault.js'
import { registerWorkoutCommands } from './commands/workout.js'
import { registerWearablesCommands, wearablesActivityListHint } from './commands/wearables.js'

interface CommandRegistration {
  id: string
  rootCommandNames: readonly string[]
  register(cli: Cli.Cli, services: CliVaultServices, inboxServices: InboxServices): void
}

const genericHealthRootCommandNames = [
  'goal',
  'condition',
  'allergy',
  'blood-test',
  'immunization',
  'family',
  'genetics',
] as const
type GenericHealthRootCommandName = typeof genericHealthRootCommandNames[number]
const healthRegistrars = {
  goal: registerGoalCommands,
  condition: registerConditionCommands,
  allergy: registerAllergyCommands,
  'blood-test': registerBloodTestCommands,
  immunization: registerImmunizationCommands,
  family: registerFamilyCommands,
  genetics: registerGeneticsCommands,
} satisfies Record<GenericHealthRootCommandName, (cli: Cli.Cli, services: VaultServices) => void>

const genericHealthCommandDescriptors: CommandRegistration[] = genericHealthRootCommandNames.map(
  (name) => ({
    id: `health:${name}`,
    rootCommandNames: [name],
    register: healthRegistrars[name],
  }),
)

const vaultCliCommandDescriptors: readonly CommandRegistration[] = [
  {
    id: 'vault',
    rootCommandNames: ['init', 'validate', 'vault'],
    register: registerVaultCommands,
  },
  {
    id: 'assistant',
    rootCommandNames: ['assistant'],
    register: registerAssistantOnboardingCommands,
  },
  {
    id: 'automation',
    rootCommandNames: ['automation'],
    register: (cli) => registerAutomationCommands(cli),
  },
  {
    id: 'batch',
    rootCommandNames: ['batch'],
    register: registerBatchCommands,
  },
  {
    id: 'assertion',
    rootCommandNames: ['assertion'],
    register: registerAssertionCommands,
  },
  {
    id: 'vitals',
    rootCommandNames: ['vitals'],
    register: registerVitalsCommands,
  },
  {
    id: 'diagnostic-test',
    rootCommandNames: ['diagnostic-test'],
    register: registerDiagnosticTestCommands,
  },
  {
    id: 'clinical-note',
    rootCommandNames: ['clinical-note'],
    register: registerClinicalNoteCommands,
  },
  {
    id: 'social-history',
    rootCommandNames: ['social-history'],
    register: registerSocialHistoryCommands,
  },
  {
    id: 'exercise',
    rootCommandNames: ['exercise'],
    register: (cli) => registerExerciseCommands(cli),
  },
  {
    id: 'scheduled-log',
    rootCommandNames: ['scheduled-log'],
    register: registerScheduledLogCommands,
  },
  {
    id: 'audit',
    rootCommandNames: ['audit'],
    register: registerAuditCommands,
  },
  {
    id: 'capture',
    rootCommandNames: ['capture'],
    register: registerCaptureCommands,
  },
  {
    id: 'commons',
    rootCommandNames: ['commons'],
    register: registerCommonsCommands,
  },
  {
    id: 'document',
    rootCommandNames: ['document'],
    register: registerDocumentCommands,
  },
  {
    id: 'device',
    rootCommandNames: ['device'],
    register: (cli, services) => registerDeviceCommands(cli, services.devices),
  },
  {
    id: 'habitat',
    rootCommandNames: ['habitat'],
    register: registerHabitatCommands,
  },
  {
    id: 'profile',
    rootCommandNames: ['profile'],
    register: registerProfileCommands,
  },
  {
    id: 'memory',
    rootCommandNames: ['memory'],
    register: registerMemoryCommands,
  },
  {
    id: 'route',
    rootCommandNames: ['route'],
    register: registerRouteCommands,
  },
  {
    id: 'meal',
    rootCommandNames: ['meal'],
    register: registerMealCommands,
  },
  {
    id: 'measurement',
    rootCommandNames: ['measurement'],
    register: registerMeasurementCommands,
  },
  {
    id: 'encounter',
    rootCommandNames: ['encounter'],
    register: registerEncounterCommands,
  },
  {
    id: 'workout',
    rootCommandNames: ['workout'],
    register: registerWorkoutCommands,
  },
  {
    id: 'intervention',
    rootCommandNames: ['intervention'],
    register: registerInterventionCommands,
  },
  {
    id: 'provider',
    rootCommandNames: ['provider'],
    register: registerProviderCommands,
  },
  {
    id: 'recipe',
    rootCommandNames: ['recipe'],
    register: registerRecipeCommands,
  },
  {
    id: 'food',
    rootCommandNames: ['food'],
    register: registerFoodCommands,
  },
  {
    id: 'event',
    rootCommandNames: ['event'],
    register: registerEventCommands,
  },
  {
    id: 'samples',
    rootCommandNames: ['samples'],
    register: registerSamplesCommands,
  },
  {
    id: 'wearables',
    rootCommandNames: ['wearables'],
    register: registerWearablesCommands,
  },
  {
    id: 'experiment',
    rootCommandNames: ['experiment'],
    register: registerExperimentCommands,
  },
  {
    id: 'journal',
    rootCommandNames: ['journal'],
    register: registerJournalCommands,
  },
  {
    id: 'read',
    rootCommandNames: ['show', 'list'],
    register: registerReadCommands,
  },
  {
    id: 'search',
    rootCommandNames: ['search', 'query', 'timeline'],
    register: registerSearchCommands,
  },
  {
    id: 'knowledge',
    rootCommandNames: ['knowledge'],
    register: registerKnowledgeCommands,
  },
  {
    id: 'export',
    rootCommandNames: ['export'],
    register: registerExportCommands,
  },
  {
    id: 'intake',
    rootCommandNames: ['intake'],
    register: registerIntakeCommands,
  },
  ...genericHealthCommandDescriptors,
  {
    id: 'medication',
    rootCommandNames: ['medication'],
    register: registerMedicationCommands,
  },
  {
    id: 'supplement',
    rootCommandNames: ['supplement'],
    register: registerSupplementCommands,
  },
  {
    id: 'regimen-protocol',
    rootCommandNames: ['regimen', 'protocol'],
    register: registerProtocolCommands,
  },
]

export function collectVaultCliDescriptorHintsByCommandName(): Map<string, string> {
  const hints = new Map<string, string>([
    ['batch', 'Repeat --command with one JSON argv array per child command. Do not include vault-cli in child argv.'],
    ['scheduled-log import-json', 'Prefer scheduled-log save for canonical typed create/update usage.'],
    ['capture add', captureCommandDescriptions.addHint],
    ['capture import-json', captureCommandDescriptions.importJsonHint],
    ['route estimate', 'Requires MAPBOX_ACCESS_TOKEN. Geometry is omitted by default; elevation is approximate; text lookups stay temporary.'],
    ['meal import-json', 'JSON escape hatch for advanced imports; typed flags may override imported scalar fields.'],
    ['measurement import-json', 'JSON escape hatch for nested links, external refs, rawRefs, media metadata, and other fields outside typed add.'],
    ['encounter scaffold', encounterCommandDescriptions.scaffoldHint],
    ['encounter payload-schema', encounterCommandDescriptions.payloadSchemaHint],
    ['encounter import-json', encounterCommandDescriptions.importJsonHint],
    ['workout import-json', 'Generate the file body from workout payload-schema. Use strengthExercises for compact repeated strength sets.'],
    ['workout payload-schema', 'Use strengthExercises for compact repeated strength sets. Pipe a matching JSON object into workout import-json --input -.'],
    ['workout format import-json', 'JSON escape hatch for routine exercises, planned sets, grouping, tags, and notes outside typed save.'],
    ['provider import-json', 'Prefer provider save for canonical typed create/update usage.'],
    ['recipe import-json', 'Prefer recipe save for canonical typed create/update usage.'],
    ['food import-json', 'Prefer food save for canonical typed create/update usage.'],
    ['event import-jsonl', 'Use for backfills with many events instead of repeated import-json calls. Run event payload-schema --for import-jsonl --kind <kind> --format json for the exact per-line contract. Each line must omit id and eventId. For a preserved workout CSV, --source-raw-ref-once requires every row to be an externalRef-free activity_session referencing that raw source and rejects the whole batch once any historical workout has referenced it. Other imports with externalRef use ordinary retry-safe dedupe; rows without externalRef are append-only. Dry-run by default; --apply writes.'],
    ['event payload-schema', 'Use --for import-jsonl --kind <kind> to get the exact JSON object schema for one JSONL row. Include externalRef for retry-safe dedupe; omit it only for append-only imports.'],
    ['wearables activity list', wearablesActivityListHint],
    ['knowledge score-challenge', 'Pass --input @file.json or -. The body contains only the frozen format, additive scorecard, and explicit normalized participant-component observations.'],
    ['medication history add', 'This writes a completed medication regimen, not a point-in-time intake event.'],
    ['supplement save', 'Repeat --ingredient with one shell-quoted JSON object: compound required; label, amount, unit, active, note optional. Do not pass ingredient text or arrays. Label units such as "mcg DFE", "mg NE", and "billion CFU" are normalized before saving.'],
  ])

  for (const name of ['assertion', 'vitals', 'diagnostic-test', 'clinical-note', 'social-history']) {
    hints.set(`${name} import-json`, `Run ${name} payload-schema for the writable contract and ${name} scaffold for a representative example.`)
  }

  for (const name of genericHealthRootCommandNames) {
    const descriptor = healthEntityDescriptorByCommandName.get(name)
    if (!descriptor || !hasHealthCommandDescriptor(descriptor)) {
      throw new Error(`No health command descriptor exists for "${name}".`)
    }

    for (const action of ['list', 'scaffold', 'show'] as const) {
      const hint = descriptor.command.hints?.[action]?.trim()
      if (hint) hints.set(`${name} ${action}`, hint)
    }
    if (descriptor.core.payloadSchema) {
      hints.set(`${name} import-json`, `Use --input @file.json or -. Run ${name} payload-schema --format json for the exact file-body contract, or ${name} scaffold for a representative starter payload.`)
      hints.set(`${name} payload-schema`, `Use this for the exact file-body contract; use ${name} scaffold for a representative starter payload.`)
    } else {
      hints.set(`${name} import-json`, `Use --input @file.json or -. Run ${name} scaffold for a representative starter payload.`)
    }
  }

  return hints
}

function assertValidVaultCliCommandManifest(
  descriptors: readonly CommandRegistration[],
) {
  const descriptorIds = new Set(descriptors.map((descriptor) => descriptor.id))
  if (descriptorIds.size !== descriptors.length) {
    throw new Error('vaultCliCommandDescriptors contains duplicate descriptor ids.')
  }

  const rootCommandNames = new Set(
    descriptors.flatMap((descriptor) => [...descriptor.rootCommandNames]),
  )
  const expectedRootCommandCount = descriptors.reduce(
    (count, descriptor) => count + descriptor.rootCommandNames.length,
    0,
  )

  if (rootCommandNames.size !== expectedRootCommandCount) {
    throw new Error('vaultCliCommandDescriptors contains duplicate root command names.')
  }
}

assertValidVaultCliCommandManifest(vaultCliCommandDescriptors)

const ROOT_COMMAND_NAMES_EXEMPT_FROM_VAULT = new Set([
  'commons',
  'model',
  'route',
])

export function registerVaultCliCommandDescriptors(input: {
  cli: Cli.Cli
  services: VaultServices | CliVaultServices
  inboxServices: InboxServices
  excludeDescriptorIds?: ReadonlySet<string>
}) {
  const services = ensureCliVaultServices(input.services)

  for (const descriptor of vaultCliCommandDescriptors) {
    if (input.excludeDescriptorIds?.has(descriptor.id)) {
      continue
    }

    descriptor.register(input.cli, services, input.inboxServices)
  }
}

export function collectVaultCliDescriptorRootCommandNames() {
  return vaultCliCommandDescriptors.flatMap((descriptor) => descriptor.rootCommandNames)
}

export function collectVaultRequiredCliDescriptorRootCommandNames() {
  return collectVaultCliDescriptorRootCommandNames().filter(
    (commandName) => !ROOT_COMMAND_NAMES_EXEMPT_FROM_VAULT.has(commandName),
  )
}

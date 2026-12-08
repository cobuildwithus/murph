import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Cli } from 'incur'
import { test } from 'vitest'
import { appendJsonlRecord, deleteEvent, readEvent, upsertEvent } from '@murphai/core'
import { createIntegratedVaultServices } from '@murphai/vault-usecases'
import { buildJournalView, readVault } from '@murphai/query'
import { createBrowserVaultReplica, parseBrowserVaultReplica } from '@murphai/query/browser'
import { incurErrorBridge } from '../src/incur-error-bridge.js'
import { registerEventCommands } from '../src/commands/event.js'
import { registerVaultCommands } from '../src/commands/vault.js'
import type { CliEnvelope } from './cli-test-helpers.js'
import { requireData } from './cli-test-helpers.js'

interface CommandSchema {
  options: {
    properties: Record<string, unknown>
    required?: string[]
  }
}

interface EventAddEnvelope {
  eventId: string
  kind: string
  ledgerFile: string
}

interface EventShowEnvelope {
  entity: {
    id: string
    kind: string
    title: string | null
    occurredAt: string | null
    data: Record<string, unknown>
  }
}

function createSliceCli() {
  const cli = Cli.create('vault-cli', {
    description: 'typed event slice test cli',
    version: '0.0.0-test',
  })
  cli.use(incurErrorBridge)
  const services = createIntegratedVaultServices()

  registerVaultCommands(cli, services)
  registerEventCommands(cli, services)

  return cli
}

async function runSliceCli<TData>(args: string[]): Promise<CliEnvelope<TData>> {
  const cli = createSliceCli()
  const output: string[] = []

  await cli.serve([...args, '--full-output', '--format', 'json'], {
    env: process.env,
    exit: () => {},
    stdout(chunk) {
      output.push(chunk)
    },
  })

  return JSON.parse(output.join('').trim()) as CliEnvelope<TData>
}

async function runSliceCliRaw(args: string[]) {
  const cli = createSliceCli()
  const output: string[] = []

  await cli.serve([...args, '--format', 'json'], {
    env: process.env,
    exit: () => {},
    stdout(chunk) {
      output.push(chunk)
    },
  })

  return output.join('').trim()
}

function parseCommandSchema(raw: string): CommandSchema {
  return JSON.parse(raw) as CommandSchema
}

function assertSchemaProperties(
  schema: CommandSchema,
  expectedProperties: readonly string[],
) {
  for (const property of expectedProperties) {
    assert.equal(
      property in schema.options.properties,
      true,
      `expected schema property ${property}`,
    )
  }
}

function assertRequiredOptions(
  schema: CommandSchema,
  expectedRequiredOptions: readonly string[],
) {
  assert.deepEqual(
    [...new Set(schema.options.required ?? [])].sort(),
    [...expectedRequiredOptions].sort(),
  )
}

test('typed event write schemas expose concrete fields and keep JSON input on explicit import only', async () => {
  const noteSchema = parseCommandSchema(
    await runSliceCliRaw(['event', 'note', 'add', '--schema']),
  )
  const symptomSchema = parseCommandSchema(
    await runSliceCliRaw(['event', 'symptom', 'add', '--schema']),
  )
  const observationSchema = parseCommandSchema(
    await runSliceCliRaw(['event', 'observation', 'add', '--schema']),
  )
  const supplementIntakeSchema = parseCommandSchema(
    await runSliceCliRaw(['event', 'supplement-intake', 'add', '--schema']),
  )
  const importJsonSchema = parseCommandSchema(
    await runSliceCliRaw(['event', 'import-json', '--schema']),
  )

  for (const schema of [
    noteSchema,
    symptomSchema,
    observationSchema,
    supplementIntakeSchema,
  ]) {
    assertSchemaProperties(schema, ['occurredAt', 'source', 'title'])
    assert.equal('input' in schema.options.properties, false)
  }

  assertSchemaProperties(noteSchema, ['note', 'noteType', 'relatedId', 'tag', 'icon', 'timing'])
  assertRequiredOptions(noteSchema, ['vault', 'note'])

  assertSchemaProperties(symptomSchema, ['symptom', 'severity', 'bodyRegion', 'note', 'tag'])
  assertRequiredOptions(symptomSchema, ['vault', 'symptom'])

  assertSchemaProperties(observationSchema, ['metric', 'value', 'unit', 'note', 'tag'])
  assertRequiredOptions(observationSchema, ['vault', 'metric', 'value', 'unit'])

  assertSchemaProperties(supplementIntakeSchema, [
    'supplementName',
    'dose',
    'unit',
    'note',
    'tag',
  ])
  assertRequiredOptions(supplementIntakeSchema, [
    'vault',
    'supplementName',
  ])

  assert.equal('input' in importJsonSchema.options.properties, true)
  assertRequiredOptions(importJsonSchema, ['vault', 'input'])
})

test('typed event write commands persist common event records without JSON input', { concurrent: false }, async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'murph-cli-event-typed-'))

  try {
    const initResult = await runSliceCli<{ created: boolean }>([
      'init',
      '--vault',
      vaultRoot,
    ])
    assert.equal(initResult.ok, true)

    const note = await runSliceCli<EventAddEnvelope>([
      'event',
      'note',
      'add',
      '--note',
      'Felt steady after lunch.',
      '--title',
      'Lunch note',
      '--occurred-at',
      '2026-03-12T12:15:00.000Z',
      '--tag',
      'reflection',
      '--note-type',
      'journal-outcome',
      '--related-id',
      'evt_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      '--vault',
      vaultRoot,
    ])
    const symptom = await runSliceCli<EventAddEnvelope>([
      'event',
      'symptom',
      'add',
      '--symptom',
      'headache',
      '--severity',
      '4',
      '--body-region',
      'temple',
      '--note',
      'Resolved after breakfast.',
      '--occurred-at',
      '2026-03-12T08:15:00.000Z',
      '--vault',
      vaultRoot,
    ])
    const observation = await runSliceCli<EventAddEnvelope>([
      'event',
      'observation',
      'add',
      '--metric',
      'resting-heart-rate',
      '--value',
      '55',
      '--unit',
      'bpm',
      '--note',
      'Morning wearable reading.',
      '--occurred-at',
      '2026-03-13T07:30:00.000Z',
      '--vault',
      vaultRoot,
    ])
    const deviceObservation = await runSliceCli<EventAddEnvelope>([
      'event',
      'observation',
      'add',
      '--metric',
      'heart-rate',
      '--value',
      '72',
      '--unit',
      'bpm',
      '--source',
      'device',
      '--occurred-at',
      '2026-03-13T07:31:00.000Z',
      '--vault',
      vaultRoot,
    ])
    const supplement = await runSliceCli<EventAddEnvelope>([
      'event',
      'supplement-intake',
      'add',
      '--supplement-name',
      'Magnesium glycinate',
      '--dose',
      '200',
      '--unit',
      'mg',
      '--note',
      'Taken with dinner.',
      '--occurred-at',
      '2026-03-13T19:00:00.000Z',
      '--vault',
      vaultRoot,
    ])

    assert.equal(note.ok, true, JSON.stringify(note))
    assert.equal(note.meta?.command, 'event note add')
    assert.equal(requireData(note).kind, 'note')
    assert.match(requireData(note).eventId, /^evt_/u)

    assert.equal(symptom.ok, true, JSON.stringify(symptom))
    assert.equal(symptom.meta?.command, 'event symptom add')
    assert.equal(requireData(symptom).kind, 'symptom')

    assert.equal(observation.ok, true, JSON.stringify(observation))
    assert.equal(observation.meta?.command, 'event observation add')
    assert.equal(requireData(observation).kind, 'observation')

    assert.equal(deviceObservation.ok, true, JSON.stringify(deviceObservation))
    assert.equal(deviceObservation.meta?.command, 'event observation add')
    assert.equal(requireData(deviceObservation).kind, 'observation')

    assert.equal(supplement.ok, true, JSON.stringify(supplement))
    assert.equal(supplement.meta?.command, 'event supplement-intake add')
    assert.equal(requireData(supplement).kind, 'supplement_intake')

    const shownNote = await runSliceCli<EventShowEnvelope>([
      'event',
      'show',
      requireData(note).eventId,
      '--vault',
      vaultRoot,
    ])
    const shownSymptom = await runSliceCli<EventShowEnvelope>([
      'event',
      'show',
      requireData(symptom).eventId,
      '--vault',
      vaultRoot,
    ])
    const shownObservation = await runSliceCli<EventShowEnvelope>([
      'event',
      'show',
      requireData(observation).eventId,
      '--vault',
      vaultRoot,
    ])
    const shownDeviceObservation = await runSliceCli<EventShowEnvelope>([
      'event',
      'show',
      requireData(deviceObservation).eventId,
      '--vault',
      vaultRoot,
    ])
    const shownSupplement = await runSliceCli<EventShowEnvelope>([
      'event',
      'show',
      requireData(supplement).eventId,
      '--vault',
      vaultRoot,
    ])

    assert.equal(shownNote.ok, true)
    assert.equal(requireData(shownNote).entity.kind, 'note')
    assert.equal(requireData(shownNote).entity.title, 'Lunch note')
    assert.equal(requireData(shownNote).entity.data.note, 'Felt steady after lunch.')
    assert.equal(requireData(shownNote).entity.data.noteType, 'journal-outcome')
    assert.deepEqual(requireData(shownNote).entity.data.links, [{
      targetId: 'evt_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      type: 'related_to',
    }])
    assert.deepEqual(requireData(shownNote).entity.data.tags, ['reflection', 'timing-timed', 'journal-icon-note'])

    assert.equal(shownSymptom.ok, true)
    assert.equal(requireData(shownSymptom).entity.kind, 'symptom')
    assert.equal(requireData(shownSymptom).entity.data.symptom, 'headache')
    assert.equal(requireData(shownSymptom).entity.data.intensity, 4)
    assert.equal(requireData(shownSymptom).entity.data.bodySite, 'temple')

    assert.equal(shownObservation.ok, true)
    assert.equal(requireData(shownObservation).entity.kind, 'observation')
    assert.equal(requireData(shownObservation).entity.data.metric, 'resting-heart-rate')
    assert.equal(requireData(shownObservation).entity.data.queryVisibility, 'default')
    assert.equal(requireData(shownObservation).entity.data.value, 55)
    assert.equal(requireData(shownObservation).entity.data.unit, 'bpm')
    assert.equal(requireData(shownObservation).entity.data.visibility, 'display')

    assert.equal(shownDeviceObservation.ok, false)
    assert.equal(shownDeviceObservation.error?.code, 'not_found')
    const deviceLedgerRaw = await readFile(
      path.join(vaultRoot, requireData(deviceObservation).ledgerFile),
      'utf8',
    )
    const deviceLedgerEvent = deviceLedgerRaw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.id === requireData(deviceObservation).eventId)
    assert.equal(deviceLedgerEvent?.source, 'device')
    assert.equal('queryVisibility' in (deviceLedgerEvent ?? {}), false)
    assert.equal('visibility' in (deviceLedgerEvent ?? {}), false)

    assert.equal(shownSupplement.ok, true)
    assert.equal(requireData(shownSupplement).entity.kind, 'supplement_intake')
    assert.equal(
      requireData(shownSupplement).entity.data.supplementName,
      'Magnesium glycinate',
    )
    assert.equal(requireData(shownSupplement).entity.data.dose, 200)
    assert.equal(requireData(shownSupplement).entity.data.unit, 'mg')
  } finally {
    await rm(vaultRoot, { recursive: true, force: true })
  }
})

test('symptom and intake writes preserve unknown details and reject incomplete doses', async () => {
  const vault = await mkdtemp(path.join(tmpdir(), 'murph-optional-health-fields-'))
  try {
    requireData(await runSliceCli(['init', '--vault', vault]))
    const cases = [
      { command: 'symptom', nameFlag: '--symptom', name: 'Hoarseness', field: 'symptom', omitted: ['intensity'] },
      { command: 'medication-intake', nameFlag: '--medication-name', name: 'Tablet A', field: 'medicationName', omitted: ['dose', 'unit'] },
      { command: 'supplement-intake', nameFlag: '--supplement-name', name: 'Vitamin B12', field: 'supplementName', omitted: ['dose', 'unit'] },
    ]
    for (const entry of cases) {
      const argv = ['event', entry.command, 'add', entry.nameFlag, entry.name, '--vault', vault]
      const written = requireData(await runSliceCli<EventAddEnvelope>(argv))
      const { entity } = requireData(await runSliceCli<EventShowEnvelope>([
        'event', 'show', written.eventId, '--vault', vault,
      ]))
      assert.equal(entity.data[entry.field], entry.name)
      for (const field of entry.omitted) {
        assert.equal(Object.hasOwn(entity.data, field), false)
      }
      if (entry.command !== 'symptom') {
        for (const partialDose of [['--dose', '5'], ['--unit', 'mg']]) {
          const rejected = await runSliceCli([...argv, ...partialDose])
          assert.equal(rejected.ok, false)
          assert.equal(rejected.error?.code, 'contract_invalid')
        }
        const list = requireData(await runSliceCli<{ count: number }>([
          'event', 'list', '--kind', written.kind, '--vault', vault,
        ]))
        assert.equal(list.count, 1)
      }
    }
  } finally {
    await rm(vault, { recursive: true, force: true })
  }
})

test('Journal notes preserve time precision and selected icons through canonical writes and browser replicas', async () => {
  const vault = await mkdtemp(path.join(tmpdir(), 'murph-note-presentation-'))
  try {
    requireData(await runSliceCli(['init', '--vault', vault, '--timezone', 'Pacific/Kiritimati']))
    const cases = [
      { title: 'Daily context', timing: 'all_day', time: '2026-05-18', icon: 'note' },
      { title: 'Early stretch', timing: 'morning', time: '2026-05-18', icon: 'mobility' },
      { title: 'Break outside', timing: 'afternoon', time: '2026-05-18', icon: 'sunlight' },
      { title: 'Evening reading', timing: 'evening', time: '2026-05-18', icon: 'note' },
      { title: 'Late shift', timing: 'night', time: '2026-05-18', icon: 'work' },
      { title: 'Unspecified period', timing: 'unknown', time: '2026-05-18', icon: 'note' },
      { title: 'Lunch', timing: 'timed', time: '2026-05-18T12:00:00+14:00', icon: 'meal' },
    ]
    const ids: string[] = []
    for (const item of cases) {
      const result = requireData(await runSliceCli<EventAddEnvelope>([
        'event', 'note', 'add', '--vault', vault, '--note-type', 'journal-context',
        '--title', item.title, '--note', item.title, '--occurred-at', item.time,
        '--timing', item.timing, '--icon', item.icon, '--tag', 'timing-late',
      ]))
      ids.push(result.eventId)
    }
    const defaultNote = requireData(await runSliceCli<EventAddEnvelope>([
      'event', 'note', 'add', '--vault', vault, '--note-type', 'journal-context',
      '--title', 'Date only', '--note', 'Date only', '--occurred-at', '2026-05-18',
    ]))
    const view = buildJournalView(await readVault(vault), [], { asOf: '2026-05-19' })
    assert.equal(view.days.length, 1)
    assert.equal(view.days[0]?.date, '2026-05-18')
    for (const item of cases) {
      const row = view.days[0]?.events.find((entry) => entry.title === item.title)
      assert.equal(row?.timing, item.timing)
      assert.equal(row?.timeZone, 'Pacific/Kiritimati')
      assert.ok(row?.records[0]?.tags.includes(`journal-icon-${item.icon}`))
      assert.ok(row?.records[0]?.tags.includes('timing-late'))
    }
    assert.equal(view.days[0]?.events.find((entry) => entry.records[0]?.id === defaultNote.eventId)?.timing, 'unknown')
    const orderedTitles = view.days[0]?.events.map((entry) => entry.title) ?? []
    assert.deepEqual(orderedTitles.slice(0, 2), ['Daily context', 'Early stretch'])
    assert.deepEqual(orderedTitles.slice(2, 4).sort(), ['Break outside', 'Lunch'])
    assert.deepEqual(orderedTitles.slice(4, 6), ['Evening reading', 'Late shift'])
    assert.deepEqual(orderedTitles.slice(6).sort(), ['Date only', 'Unspecified period'])

    const beforeEdit = view.eventCount
    const readingId = ids[3]
    assert.ok(readingId)
    requireData(await runSliceCli([
      'event', 'edit', readingId, '--vault', vault,
      '--title', 'Reading', '--note', '25 min',
      '--occurred-at', '2026-05-18T19:40:00+14:00', '--day-key-policy', 'recompute',
      '--tag', 'timing-timed', '--tag', 'journal-icon-note', '--tag', 'timing-late',
    ]))
    const source = await readVault(vault)
    const replica = parseBrowserVaultReplica(await createBrowserVaultReplica({
      vault: source, metricPoints: [], sourceBundleHash: 'b'.repeat(64), generatedAt: '2026-05-19T00:00:00Z',
    }))
    assert.equal(replica.journal?.eventCount, beforeEdit)
    const updated = replica.journal?.days.flatMap((day) => day.events).find((entry) => entry.records[0]?.id === ids[3])
    assert.equal(updated?.title, 'Reading')
    assert.equal(updated?.summary, '25 min')
    assert.equal(updated?.timing, 'timed')
    assert.equal(updated?.date, '2026-05-18')
    assert.equal(Date.parse(updated?.occurredAt ?? ''), Date.parse('2026-05-18T19:40:00+14:00'))
    for (const invalid of [
      ['--timing', 'timed'],
      ['--icon', 'not-a-real-icon'],
    ]) {
      const result = await runSliceCli([
        'event', 'note', 'add', '--vault', vault, '--note-type', 'journal-context',
        '--note', 'Invalid note', '--occurred-at', '2026-05-18', ...invalid,
      ])
      assert.equal(result.ok, false)
    }
    assert.equal(buildJournalView(await readVault(vault), [], { asOf: '2026-05-19' }).eventCount, beforeEdit)
  } finally {
    await rm(vault, { recursive: true, force: true })
  }
})

test('Journal plan creation preserves timezone and retry identity beside supported legacy wearable history', async () => {
  const vault = await mkdtemp(path.join(tmpdir(), 'murph-cli-plan-'))
  try {
    requireData(await runSliceCli(['init', '--vault', vault, '--timezone', 'America/New_York']))
    const args = [
      'event', 'note', 'add', '--vault', vault, '--note-type', 'journal-plan',
      '--source', 'import', '--title', 'Conference trip', '--note', 'Return Sunday; equipment unknown',
      '--occurred-at', '2026-10-02T00:30:00+02:00', '--time-zone', 'Europe/Paris',
      '--plan-ends-at', '2026-10-04T18:00:00+02:00', '--plan-status', 'tentative',
      '--plan-verified-at', '2026-10-01T08:00:00Z', '--plan-category', 'travel',
      '--plan-account-id', 'synthetic-calendar', '--plan-source-id', 'synthetic-calendar/calendar-a/occurrence-1',
    ]
    const legacy = {
      id: 'evt_01JNW7YJ7MNE7M9Q2QWQK4Z3F7', kind: 'observation',
      schemaVersion: 'murph.event.v1', source: 'device',
      externalRef: { system: 'junction', resourceType: 'daily-summary', resourceId: 'legacy-body-summary-2026-07-15' },
      metric: 'body-fat-pct', observationGrain: 'daily_timeseries_aggregate',
      occurredAt: '2026-07-15T12:00:00.000Z', recordedAt: '2026-07-15T12:05:00.000Z',
      dayKey: '2026-07-15', title: 'Legacy body composition summary', unit: '%', value: 18.4,
    }
    await appendJsonlRecord({ vaultRoot: vault, relativePath: 'ledger/events/2026-07.jsonl', record: legacy })
    const saved = requireData(await runSliceCli<EventAddEnvelope>(args))
    await appendJsonlRecord({ vaultRoot: vault, relativePath: 'ledger/events/2026-07.jsonl', record: {
      ...legacy, id: 'evt_01JNW7YJ7MNE7M9Q2QWQK4Z3F8', externalRef: { ...legacy.externalRef, resourceId: 'another-legacy-summary' },
    } })
    const repeated = requireData(await runSliceCli<EventAddEnvelope>(args))
    assert.equal(repeated.eventId, saved.eventId)
    const shown = requireData(await runSliceCli<EventShowEnvelope>(['event', 'show', saved.eventId, '--vault', vault]))
    assert.equal(shown.entity.data.timeZone, 'Europe/Paris')
    assert.equal(shown.entity.data.dayKey, '2026-10-02')
    assert.deepEqual(shown.entity.data.plan, {
      endsAt: '2026-10-04T18:00:00+02:00', status: 'tentative',
      lastVerifiedAt: '2026-10-01T08:00:00Z', category: 'travel', accountId: 'synthetic-calendar',
    })
    const canonical = (await readEvent({ vaultRoot: vault, eventId: saved.eventId })).event
    await upsertEvent({ vaultRoot: vault, payload: { ...canonical, title: 'Member corrected trip' }, expectedRevision: 1 })
    assert.equal(requireData(await runSliceCli<EventAddEnvelope>(args)).eventId, saved.eventId)
    assert.equal((await readEvent({ vaultRoot: vault, eventId: saved.eventId })).event.title, 'Member corrected trip')
    await deleteEvent({ vaultRoot: vault, eventId: saved.eventId, expectedRevision: 2 })
    const deletedRetry = await runSliceCli(args)
    assert.equal(deletedRetry.ok, false)
    assert.match(JSON.stringify(deletedRetry), /source plan was deleted/)
    const incomplete = await runSliceCli(['event', 'note', 'add', '--vault', vault, '--note', 'Trip', '--note-type', 'journal-plan', '--plan-status', 'planned'])
    assert.equal(incomplete.ok, false)
  } finally { await rm(vault, { recursive: true, force: true }) }
})

test('Journal plan edits reconcile dates and verification through the public revision-checked command', async () => {
  const vault = await mkdtemp(path.join(tmpdir(), 'murph-cli-plan-edit-'))
  try {
    requireData(await runSliceCli(['init', '--vault', vault, '--timezone', 'Europe/Paris']))
    const saved = requireData(await runSliceCli<EventAddEnvelope>([
      'event', 'note', 'add', '--vault', vault, '--note-type', 'journal-plan',
      '--title', 'Trip', '--note', 'Tentative rail trip', '--source', 'import',
      '--occurred-at', '2026-10-02T10:00:00+02:00', '--time-zone', 'Europe/Paris',
      '--plan-ends-at', '2026-10-04T18:00:00+02:00', '--plan-status', 'tentative',
      '--plan-verified-at', '2026-10-01T08:00:00Z', '--plan-category', 'travel',
      '--plan-account-id', 'synthetic-calendar', '--plan-source-id', 'synthetic-calendar/trip',
    ]))
    const edit = ['event', 'edit', saved.eventId, '--vault', vault]
    requireData(await runSliceCli([...edit, '--expected-revision', '1',
      '--occurred-at', '2026-10-03T10:00:00+02:00', '--day-key-policy', 'recompute',
      '--plan-ends-at', '2026-10-05T18:00:00+02:00', '--plan-status', 'planned',
      '--plan-verified-at', '2026-10-02T08:00:00Z', '--note', 'Confirmed rail trip',
    ]))
    const event = (await readEvent({ vaultRoot: vault, eventId: saved.eventId })).event
    assert.equal(event.kind, 'note')
    if (event.kind !== 'note') throw new Error('Expected note')
    assert.equal(event.dayKey, '2026-10-03')
    assert.deepEqual(event.plan, {
      endsAt: '2026-10-05T18:00:00+02:00', status: 'planned',
      lastVerifiedAt: '2026-10-02T08:00:00Z', category: 'travel', accountId: 'synthetic-calendar',
    })
    const stale = await runSliceCli([...edit, '--expected-revision', '1', '--plan-status', 'tentative'])
    assert.equal(stale.ok, false)
    requireData(await runSliceCli([...edit, '--expected-revision', '2', '--plan-verified-at', '2026-10-03T08:00:00Z']))
    const verified = (await readEvent({ vaultRoot: vault, eventId: saved.eventId })).event
    assert.equal(verified.kind === 'note' && verified.plan?.status, 'planned')
    assert.equal(verified.kind === 'note' && verified.plan?.lastVerifiedAt, '2026-10-03T08:00:00Z')
  } finally { await rm(vault, { recursive: true, force: true }) }
})

test('long connected source identities remain bounded, distinct and retry-safe', async () => {
  const vault = await mkdtemp(path.join(tmpdir(), 'murph-cli-plan-identity-'))
  try {
    requireData(await runSliceCli(['init', '--vault', vault, '--timezone', 'UTC']))
    const args = ['event', 'note', 'add', '--vault', vault, '--note-type', 'journal-plan',
      '--title', 'Trip', '--note', 'Rail travel', '--occurred-at', '2026-10-02T10:00:00Z',
      '--plan-ends-at', '2026-10-04T18:00:00Z', '--plan-status', 'planned',
      '--plan-verified-at', '2026-10-01T08:00:00Z', '--plan-category', 'travel']
    for (const length of [200, 201, 500]) {
      const sourceId = 'x'.repeat(length)
      const saved = requireData(await runSliceCli<EventAddEnvelope>([...args, '--plan-source-id', sourceId]))
      const retry = requireData(await runSliceCli<EventAddEnvelope>([...args, '--plan-source-id', sourceId]))
      assert.equal(retry.eventId, saved.eventId)
      const key = (await readEvent({ vaultRoot: vault, eventId: saved.eventId })).event.externalRef?.resourceId
      assert.ok(key && key.length <= 200)
      if (length === 200) assert.equal(key, sourceId)
      const other = requireData(await runSliceCli<EventAddEnvelope>([...args, '--plan-source-id', sourceId.slice(0, -1) + 'y']))
      assert.notEqual(other.eventId, saved.eventId)
    }
  } finally { await rm(vault, { recursive: true, force: true }) }
})

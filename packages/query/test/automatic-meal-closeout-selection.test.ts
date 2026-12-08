import { openSqliteRuntimeDatabase } from "@murphai/runtime-state/node";
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  addMeal,
  importDeviceBatch,
  initializeVault,
  removeAutomaticMealPhoto,
  withCanonicalWriteLock,
} from '@murphai/core'
import { expect, test } from 'vitest'

import type { CanonicalEntity } from '../src/canonical-entities.ts'
import {
  insertQueryEntities,
  listStoredCanonicalEntities,
  selectAutomaticMealPhotoCloseoutEntities,
} from '../src/projection/entity-store.ts'
import { currentQueryProjectionLocation, queryProjectionSectionPath } from '../src/projection/schema.ts'
import {
  getQueryProjectionStatus,
  listAutomaticMealPhotoCloseoutEventEntitiesRuntime,
  rebuildQueryProjection,
} from '../src/query-projection.ts'

function meal(id: string, occurredAt: string, attributes: Record<string, unknown> = {}): CanonicalEntity {
  return {
    entityId: id, primaryLookupId: id, lookupIds: [id], family: 'event', recordClass: 'ledger',
    kind: 'meal', status: null, occurredAt, date: occurredAt.slice(0, 10),
    path: 'events/meals.jsonl', title: null, body: null, attributes, frontmatter: null,
    links: [], relatedIds: [], stream: null, experimentSlug: null, tags: [],
  }
}

const automatic = { externalRef: { system: 'meal-photo-capture', resourceType: 'photo' } }
const retained = { ...automatic, attachments: [{ kind: 'photo', role: 'photo', path: 'raw/synthetic.jpg' }] }

test('closeout selection bounds materialized rows after filtering and preserves retries then oldest photos', async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'murph-closeout-selection-'))
  try {
    await initializeVault({ vaultRoot })
    await rebuildQueryProjection(vaultRoot)
    const location = currentQueryProjectionLocation(vaultRoot)
    const database = openSqliteRuntimeDatabase(queryProjectionSectionPath(location, "entities"))
    try {
      database.exec('BEGIN')
      insertQueryEntities(database, [
        ...Array.from({ length: 10_000 }, (_, i) => meal(`meal_manual_${i}`, '2099-07-23T23:00:00.000Z')),
        meal('meal_newer', '2099-07-23T12:00:00.000Z', retained),
        meal('meal_oldest', '2098-01-01T12:00:00.000Z', retained),
        meal('meal_retry', '2099-07-22T12:00:00.000Z', { ...automatic, recordedAt: '2099-07-24T01:00:00.000Z', attachments: [] }),
        meal('meal_old_removal', '2097-01-01T12:00:00.000Z', { ...automatic, recordedAt: '2099-07-24T00:59:59.999Z', attachments: [] }),
        meal('meal_wrong_source', '2097-01-01T12:00:00.000Z', { ...retained, externalRef: { system: 'other', resourceType: 'photo' } }),
        meal('meal_wrong_photo_role', '2097-01-01T12:00:00.000Z', { ...automatic, attachments: [{ kind: 'photo', role: 'receipt' }] }),
        meal('meal_thumbnail_maintenance', '2097-01-01T12:00:00.000Z', { ...automatic,
          photoCapturedAt: '2097-01-01T12:00:00.000Z', photoReviewedAt: '2099-07-24T00:59:59.999Z',
          recordedAt: '2099-07-24T01:01:00.000Z', attachments: [{ kind: 'photo', role: 'photo_thumbnail' }] }),
        meal('meal_future', '2099-07-24T12:00:00.000Z', retained),
      ])
      database.exec('COMMIT')
    } finally {
      database.close()
    }
    const filters = { automaticMealPhotoCloseoutAt: '2099-07-23T21:00:00-04:00', to: '2099-07-23' }
    expect(listStoredCanonicalEntities(location, { ...filters, limit: 1 }).map(row => row.entityId)).toEqual(['meal_retry'])
    expect(listStoredCanonicalEntities(location, { ...filters, limit: 2 }).map(row => row.entityId)).toEqual(['meal_retry', 'meal_oldest'])
    expect(listStoredCanonicalEntities(location, { ...filters, limit: 10 }).map(row => row.entityId)).toEqual(['meal_retry', 'meal_oldest', 'meal_newer'])
    expect(() => listStoredCanonicalEntities(location, { automaticMealPhotoCloseoutAt: 'invalid' })).toThrow('valid occurrence timestamp')

    // Parity for offset-less UTC timestamps and object-valued attachments between SQLite and JS selector.
    const edgeEntities = [
      meal('meal_offsetless_retry', '2099-07-22T12:00:00.000Z', {
        ...automatic,
        recordedAt: '2099-07-24 01:00:00',
        attachments: [],
      }),
      meal('meal_object_attachment', '2098-06-01T12:00:00.000Z', {
        ...automatic,
        attachments: { primary: { kind: 'photo', role: 'photo', path: 'raw/synthetic.jpg' } },
      }),
    ]
    const edgeDb = openSqliteRuntimeDatabase(queryProjectionSectionPath(location, 'entities'))
    try {
      edgeDb.exec('BEGIN')
      edgeDb.exec('DELETE FROM query_entities')
      insertQueryEntities(edgeDb, edgeEntities)
      edgeDb.exec('COMMIT')
    } finally {
      edgeDb.close()
    }
    const sqlEdgeIds = listStoredCanonicalEntities(location, { ...filters, limit: 10 }).map(row => row.entityId)
    const jsEdgeIds = selectAutomaticMealPhotoCloseoutEntities(edgeEntities, filters.automaticMealPhotoCloseoutAt, 10).map(row => row.entityId)
    expect(jsEdgeIds).toEqual(sqlEdgeIds)
    expect(jsEdgeIds).toEqual(['meal_offsetless_retry', 'meal_object_attachment'])
  } finally {
    await rm(vaultRoot, { recursive: true, force: true })
  }
})

test('event-only closeout listing matches indexed selection without building or rebuilding the entities projection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'murph-closeout-event-only-'))
  const vaultRoot = path.join(root, 'vault')
  const photoPath = path.join(root, 'meal.jpg')
  try {
    await writeFile(photoPath, 'synthetic meal photo')
    await initializeVault({ timezone: 'America/New_York', vaultRoot })

    const occurrenceAt = '2099-07-23T21:00:00-04:00'
    const filters = { occurrenceAt, to: '2099-07-23' }

    await addMeal({ vaultRoot, occurredAt: '2099-07-23T23:00:00.000Z', source: 'manual', note: 'Manual meal' })
    const newer = await addMeal({
      vaultRoot, occurredAt: '2099-07-23T12:00:00.000Z', source: 'device', photoPath,
      externalRef: { system: 'meal-photo-capture', resourceType: 'photo', resourceId: 'newer' },
    })
    const oldest = await addMeal({
      vaultRoot, occurredAt: '2098-01-01T12:00:00.000Z', source: 'device', photoPath,
      externalRef: { system: 'meal-photo-capture', resourceType: 'photo', resourceId: 'oldest' },
    })
    const retry = await addMeal({
      vaultRoot, occurredAt: '2099-07-22T12:00:00.000Z', source: 'device', photoPath,
      externalRef: { system: 'meal-photo-capture', resourceType: 'photo', resourceId: 'retry' },
    })
    await removeAutomaticMealPhoto({ vaultRoot, eventId: retry.event.id, now: new Date('2099-07-24T01:00:00.000Z') })
    const oldRemoval = await addMeal({
      vaultRoot, occurredAt: '2097-01-01T12:00:00.000Z', source: 'device', photoPath,
      externalRef: { system: 'meal-photo-capture', resourceType: 'photo', resourceId: 'old-removal' },
    })
    await removeAutomaticMealPhoto({ vaultRoot, eventId: oldRemoval.event.id, now: new Date('2099-07-24T00:59:59.999Z') })
    await addMeal({
      vaultRoot, occurredAt: '2099-07-24T12:00:00.000Z', source: 'device', photoPath,
      externalRef: { system: 'meal-photo-capture', resourceType: 'photo', resourceId: 'future' },
    })

    // Unbuilt projection: reads event sources directly without creating SQLite.
    const unbuiltOne = await listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { ...filters, limit: 1 })
    const unbuiltAll = await listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { ...filters, limit: 10 })
    expect(unbuiltOne.map(row => row.entityId)).toEqual([retry.mealId])
    expect(unbuiltAll.map(row => row.entityId)).toEqual([retry.mealId, oldest.mealId, newer.mealId])
    expect((await getQueryProjectionStatus(vaultRoot)).exists).toBe(false)
    await expect(listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { occurrenceAt: 'invalid' }))
      .rejects.toThrow('valid occurrence timestamp')

    // Rebuilt fresh projection: indexed SQLite path matches identically.
    await rebuildQueryProjection(vaultRoot)
    const freshAll = await listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { ...filters, limit: 10 })
    expect(freshAll.map(row => row.entityId)).toEqual([retry.mealId, oldest.mealId, newer.mealId])

    // Wearable event write makes entities stale; closeout listing must NOT rebuild SQLite.
    await importDeviceBatch({
      vaultRoot,
      provider: 'garmin',
      importedAt: '2099-07-23T15:00:00.000Z',
      events: [{
        kind: 'observation',
        occurredAt: '2099-07-23T14:00:00.000Z',
        recordedAt: '2099-07-23T14:01:00.000Z',
        timeZone: 'UTC',
        title: 'Synthetic steps',
        externalRef: { system: 'garmin', resourceType: 'daily', resourceId: 'steps-1' },
        fields: { metric: 'steps', value: 250, unit: 'count' },
      }],
    })
    expect((await getQueryProjectionStatus(vaultRoot)).fresh).toBe(false)
    const staleAll = await listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { ...filters, limit: 10 })
    expect(staleAll.map(row => row.entityId)).toEqual([retry.mealId, oldest.mealId, newer.mealId])
    expect((await getQueryProjectionStatus(vaultRoot)).fresh).toBe(false)

    // lockTimeoutMs: 0 re-enters for the same lock owner and fails fast for a foreign owner.
    await withCanonicalWriteLock(vaultRoot, async () => {
      const reentrant = await listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { ...filters, limit: 1, lockTimeoutMs: 0 })
      expect(reentrant.map(row => row.entityId)).toEqual([retry.mealId])
    })
    let releaseForeign!: () => void
    let markForeignHeld!: () => void
    const foreignHeld = new Promise<void>(resolve => { markForeignHeld = resolve })
    const foreignOwner = withCanonicalWriteLock(vaultRoot, async () => {
      markForeignHeld()
      await new Promise<void>(resolve => { releaseForeign = resolve })
    })
    await foreignHeld
    try {
      await expect(listAutomaticMealPhotoCloseoutEventEntitiesRuntime(vaultRoot, { ...filters, limit: 1, lockTimeoutMs: 0 }))
        .rejects.toMatchObject({ code: 'CANONICAL_WRITE_LOCKED' })
    } finally {
      releaseForeign()
      await foreignOwner
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

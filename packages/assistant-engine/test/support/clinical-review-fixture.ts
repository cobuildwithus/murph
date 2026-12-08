import { createHash, randomUUID } from 'node:crypto'
import { clinicalChangeRunRef } from '@murphai/core'
import { importAppleHealthClinicalBatch, importClinicalFhirSnapshot } from '@murphai/vault-usecases/clinical-records'

const at = '2026-11-15T14:00:00.000Z'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const chart = { sourceBundleHash: 'd'.repeat(64), fhirBaseUrlHash: digest('https://cinderbay.example/r4'), patientIdHash: digest('chart-f') }
const result = (id: string, label: string, occurredAt = at) => ({
  id, resourceType: 'Observation', status: 'final', subject: { reference: 'Patient/chart-f' },
  meta: { lastUpdated: occurredAt }, effectiveDateTime: occurredAt, code: { text: label }, valueString: 'Pending',
  category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
})

function importSmartResults(vaultRoot: string, runId: string, fetchedAt: string, resources: ReturnType<typeof result>[],
  evidenceRepresentation?: 'original-json-v1') {
  const slice = { queryScopeId: 'labs', sliceId: 'whole', resourceType: 'Observation' as const, coverage: 'whole-family' as const, queryFingerprint: 'b'.repeat(64) }
  return importClinicalFhirSnapshot({ vaultRoot, sourceSystem: 'epic-fhir', connectionId: 'synthetic-hospital',
    retrievalJobId: runId + '-batch-0', batch: { runId, index: 0 }, generation: 1, assertCurrent: async () => {},
    ...(evidenceRepresentation && { evidenceRepresentation }),
    fetchedAt, fhirBaseUrlHash: chart.fhirBaseUrlHash, patientIdHash: chart.patientIdHash,
    requestedScopes: [], grantedScopes: [], retrievalProtocol: 'query-slices-receipts-v3', retrievalSlices: [slice], completedRetrievalSlices: [],
    pages: [{ ...slice, content: JSON.stringify({ resourceType: 'Bundle', entry: resources.map(resource => ({ resource })) }) }],
  })
}

/** An in-flight SMART run admitted before original-JSON evidence was available. */
export function importLegacySmartReviewFixture(vaultRoot: string, runId: string, fetchedAt: string) {
  return importSmartResults(vaultRoot, runId, fetchedAt, [result('copper', 'Copper', fetchedAt)])
}

/** Synthetic mixed daily run. Apple already supplied one of the two hospital results. */
export async function importClinicalReviewFixture(vaultRoot: string, mixed: boolean) {
  const first = result('copper', 'Copper')
  await importAppleHealthClinicalBatch({ vaultRoot, acceptedAt: at, assertCurrent: async () => {},
    body: Buffer.from(JSON.stringify({ schemaVersion: 1, batchId: randomUUID(), enrollmentId: randomUUID(),
      chart, clinicalType: 'labResultRecord', records: [{ release: 'R4', resourceJson: JSON.stringify(first) }] })) })
  const runId = randomUUID()
  const resources = mixed ? [first, result('zinc', 'Zinc')] : [first]
  const snapshot = await importSmartResults(vaultRoot, runId, at, resources, 'original-json-v1')
  const withdraw = () => importSmartResults(vaultRoot, randomUUID(), at, resources.map(r => ({
    ...r, status: 'entered-in-error', meta: { lastUpdated: '2026-11-16T14:00:00Z' },
  })), 'original-json-v1')
  return { runId, runRef: clinicalChangeRunRef(runId), snapshot, withdraw }
}

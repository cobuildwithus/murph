import { createHash, randomUUID } from 'node:crypto'
import { clinicalChangeRunRef } from '@murphai/core'
import { importAppleHealthClinicalBatch, importClinicalFhirSnapshot } from '@murphai/vault-usecases/clinical-records'

/** Synthetic mixed daily run. Apple already supplied one of the two hospital results. */
export async function importClinicalReviewFixture(vaultRoot: string, mixed: boolean) {
  const at = '2026-11-15T14:00:00.000Z'
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const chart = { sourceBundleHash: 'd'.repeat(64), fhirBaseUrlHash: digest('https://cinderbay.example/r4'), patientIdHash: digest('chart-f') }
  const result = (id: string, label: string) => ({
    id, resourceType: 'Observation', status: 'final', subject: { reference: 'Patient/chart-f' },
    meta: { lastUpdated: at }, effectiveDateTime: at, code: { text: label }, valueString: 'Pending',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
  })
  const first = result('copper', 'Copper')
  await importAppleHealthClinicalBatch({ vaultRoot, acceptedAt: at, assertCurrent: async () => {},
    body: Buffer.from(JSON.stringify({ schemaVersion: 1, batchId: randomUUID(), enrollmentId: randomUUID(),
      chart, clinicalType: 'labResultRecord', records: [{ release: 'R4', resourceJson: JSON.stringify(first) }] })) })
  const runId = randomUUID()
  const slice = { queryScopeId: 'labs', sliceId: 'whole', resourceType: 'Observation' as const, coverage: 'whole-family' as const, queryFingerprint: 'b'.repeat(64) }
  const resources = mixed ? [first, result('zinc', 'Zinc')] : [first]
  const upload = (runId: string, resources: ReturnType<typeof result>[]) => importClinicalFhirSnapshot({ vaultRoot, sourceSystem: 'epic-fhir', connectionId: 'synthetic-hospital',
    retrievalJobId: runId + '-batch-0', batch: { runId, index: 0 }, generation: 1, assertCurrent: async () => {},
    evidenceRepresentation: 'original-json-v1', fetchedAt: at, fhirBaseUrlHash: chart.fhirBaseUrlHash, patientIdHash: chart.patientIdHash,
    requestedScopes: [], grantedScopes: [], retrievalProtocol: 'query-slices-receipts-v3', retrievalSlices: [slice], completedRetrievalSlices: [],
    pages: [{ ...slice, content: JSON.stringify({ resourceType: 'Bundle', entry: resources.map(resource => ({ resource })) }) }],
  })
  const snapshot = await upload(runId, resources)
  const withdraw = () => upload(randomUUID(), resources.map(r => ({ ...r, status: 'entered-in-error', meta: { lastUpdated: '2026-11-16T14:00:00Z' } })))
  return { runId, runRef: clinicalChangeRunRef(runId), snapshot, withdraw }
}

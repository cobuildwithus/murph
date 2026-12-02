# Apple Health clinical records sync

Active · 2026-12-01

A member who already has records in Apple Health can choose which categories Murph may import. Apple manages the portal connections. The app needs neither a hospital directory search nor portal credentials. Available history depends on what HealthKit exposes for that person and category.

**Built in this checkout.** Complete Murph backend/runtime vertical slice: byte-bounded v1 decoder, vault consumer (`importAppleHealthClinicalBatch`), Prisma schema/migration (`20261201010000_apple_clinical_intake`), Cloudflare encrypted multipart staging + R2 lifecycle + deletion, hosted-execution/assistant-runtime mailbox pointer + fenced read/ack consumer, `/api/device-sync/companion/clinical-records/*` routes (gated behind `MURPH_APPLE_CLINICAL_UPLOAD_ENABLED=1`), `GET /api/clinical-records/companion/sources` Apple Health row, and consent withdrawal/retention/account-deletion hooks. **Follow-up before enabling flag.** Implement the Swift `HKClinicalRecord` client in `murph-ios` and ship the cross-source presentation deduplication gate below.

## Swift acquisition

Enable HealthKit and its Clinical Health Records capability on the signed app target and provisioning profile. Include `health-records` in `com.apple.developer.healthkit.access`, plus `NSHealthShareUsageDescription` and `NSHealthClinicalHealthRecordsShareUsageDescription`. Explain the import, destination and processing before prompting. Check `HKHealthStore.isHealthDataAvailable()`, resolve available types with `HKObjectType.clinicalType(forIdentifier:)`, then request read access to the selected set with `toShare: nil`. An empty query can mean no visible data or limited permission. [Apple setup](https://developer.apple.com/documentation/healthkit/accessing-health-records) · [Entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.healthkit.access)

| Swift identifier and wire value (without the leading dot) | Admitted R4 resource families |
| --- | --- |
| `.allergyRecord` | AllergyIntolerance |
| `.clinicalNoteRecord` | DocumentReference, DiagnosticReport |
| `.conditionRecord` | Condition |
| `.immunizationRecord` | Immunization |
| `.labResultRecord` | Observation, DiagnosticReport |
| `.medicationRecord` | MedicationRequest, MedicationDispense, MedicationStatement |
| `.procedureRecord` | Procedure |
| `.vitalSignRecord` | Observation |

V1 omits `.coverageRecord` because the importer has no insurance-coverage mapping. Start one serialized `HKAnchoredObjectQuery` per selected type with `predicate: nil`, the saved anchor (initially nil) and limit 50. Scope archived anchors and pending pages to Murph member, local HealthKit store, type and enrollment generation. Drain on foreground sync. An observer callback may request another drain when supported. HealthKit sets `HKSample.startDate` and `endDate` to download times. Omit both from the wire. Use FHIR fields such as `effectiveDateTime`, `issued` and `recordedDate` for clinical timing. [Apple anchored query](https://developer.apple.com/documentation/healthkit/hkanchoredobjectquery) · [Clinical record dates](https://developer.apple.com/documentation/healthkit/hkclinicalrecord)

For each added sample, inspect `record.fhirResource?.fhirVersion.fhirRelease`. Emit original UTF-8 `String(data: fhir.data, encoding: .utf8)` for `.r4`. Emit a body-free marker for `.dstu2` and for other releases. Check HealthKit's resource type and identifier against the JSON. Group R4 records by type and chart tuple below. If Health exposes multiple patient contexts, ask the member which charts are theirs before enrolling them. A matching patient hash proves batch consistency only. Keep deleted-object UUIDs local. An `HKDeletedObject` indicates disappearance from HealthKit and grants no authority to retract a hospital fact. A newer, explicitly withdrawn FHIR revision uses existing importer retraction rules. [Apple release handling](https://developer.apple.com/documentation/healthkit/accessing-a-user-s-clinical-records) · [Record identity](https://developer.apple.com/documentation/healthkit/hkfhirresource/identifier)

Atomically save the pending anchor, exact encoded chunks and random v4 UUID per chunk in device-protected, backup-excluded storage. Process one query page at a time. Advance the committed anchor only after every chunk has a terminal success receipt and local omissions have been accounted for. A deletion-only or empty page may advance locally after a successful query. Record nil resources, unsupported families, malformed bindings and single oversized resources as typed local omissions with counts visible as partial coverage. Split oversized multi-record envelopes before sending. Stop on query errors. Logout, member switch, disable and consent withdrawal cancel in-flight tasks and erase the old member's pending data and anchors. A new member needs a fresh explicit enrollment before starting again at nil.

## Upload contract

Planned `POST /api/device-sync/companion/clinical-records`, `Content-Type: application/json`, `Authorization: Bearer <native session>`, no cookies. The current `requireActiveHostedMemberAuthFromBearerToken` uses Better Auth. Legacy Privy identity tokens receive `426 AUTH_CLIENT_UPGRADE_REQUIRED`. Use the same session as companion admission. Device status and Junction credentials grant no clinical write access.

On explicit opt-in, POST `{}` to `/api/device-sync/companion/clinical-records/enrollment` for 200 `{enrollmentId}`. Reuse the current enrollment on retry. Each re-enrollment after disable or withdrawal gets a new server-generated UUIDv4. DELETE `/api/device-sync/companion/clinical-records/enrollment/<enrollmentId>` disables only that generation and returns 204. Check the body’s enrollment at admission and at consumption. Return 409 `STALE_ENROLLMENT` for an obsolete ID and discard its outbox. The app must never relabel an old batch with a new generation.

The complete request shape below uses Swift case names for `clinicalType`. All envelope objects are closed. Limit the actual streamed UTF-8 body to 1,048,576 bytes, regardless of Content-Length. Accept 1–50 entries and at most 262,144 UTF-8 bytes and 64 nesting levels per R4 resource. The byte decoder enforces these limits again after decryption.

```ts
type Batch = {
  schemaVersion: 1
  enrollmentId: string            // server-issued UUIDv4, frozen with the page
  batchId: string                 // UUIDv4, reuse on retry
  clinicalType: ClinicalType      // one value from the table
  chart?: {
    sourceBundleHash: string
    patientIdHash: string
    fhirBaseUrlHash?: string
  }
  records: (
    | { release: "R4", resourceJson: string }
    | { release: "DSTU2" }
    | { release: "unknown" }
  )[]
}
```

All hashes are lowercase hex SHA-256 of UTF-8. For any R4 entry require `chart`. Hash the exact `record.sourceRevision.source.bundleIdentifier` for `sourceBundleHash`. Hash the case-sensitive patient ID alone for `patientIdHash`. Read `patient.reference` for immunizations and allergies, `subject.reference` for the remaining families. Require `Patient/<id>` with an optional `/_history/<version>` suffix, or the equivalent absolute reference beneath the same FHIR base. Both patient fields, when present, must agree. Patient IDs use 1–64 ASCII letters, digits, dots or hyphens. Resource IDs use the same alphabet up to Murph's 200-character bound.

When `fhir.sourceURL` is a credential-free HTTPS resource URL, strip the exact terminal `/<resourceType>/<id>` and optional `/_history/<version>`. Reject query and fragment. Hash the normalized origin (lowercase host, omit default port) plus the case-preserving encoded base path without trailing slashes, matching `hashClinicalFhirBaseUrl`. Omit the hash if a base cannot be established. Relative patient references still work in a synthetic source namespace. Absolute references require a matching supplied base hash. URLs, FHIR references and attachments are evidence only. The consumer performs no network reads. [Apple source URL](https://developer.apple.com/documentation/healthkit/hkfhirresource/sourceurl)

**Planned replies.** POST returns 202 `{batchId,status:"queued"}` once staging and the mailbox pointer are durable. An exact replay returns the current receipt and re-signals pending work. Poll `GET /api/device-sync/companion/clinical-records/batches/<batchId>` with the same member bearer. GET returns 200 with the queued shape, or `{batchId,status:"complete",r4,dstu2,unknownRelease,unorderableRevision,reviewed,created,superseded,retracted}`. All counts are nonnegative integers. `r4` counts retained resources, including reviewed records. `unorderableRevision` counts R4 resources lacking a comparable source revision and overlaps `reviewed`. Use original receipt changes for creation, supersession and retraction counts across retries. A marker-only batch completes with zero R4 and change counts. A terminal import conflict returns `{batchId,status:"failed",code:"CLINICAL_IMPORT_CONFLICT"}` and leaves the anchor pending for explicit recovery.

Return no-store JSON using the companion error envelope `{error:{code,message,retryable?}}`. For new work, map invalid shape to 400 `INVALID_BATCH`, either byte limit to 413 `BODY_TOO_LARGE` or `RESOURCE_TOO_LARGE`, and reuse of a batch ID with different bytes to 409 `BATCH_CONTENT_CONFLICT`. Reject missing/expired bearer with 401, blocked access/consent with 403, and return 404 on receipt lookup outside the member. Back off with jitter on 429, 5xx or network failure. Retain exact bytes and the old anchor. After ambiguous success, check the receipt before resending. Pause for sign-in, upgrade or reconsent where required.

## Vault identity and overlap

Raw evidence is grouped into one immutable page per FHIR family. `healthkit-anchor` slices claim no completeness, SMART scopes or authority to fetch documents. Canonical identity in the member vault uses Apple source system, source bundle hash, patient hash, resource type and resource ID. It survives changes in anchor, chunk, sample UUID and optional source URL. Clinical dates come from FHIR. The existing history-note mapping explicitly labels a FHIR source-update timestamp when the event date is unknown. Only comparable `meta.lastUpdated` orders Apple revisions. An unversioned R4 record stays raw. Core handles stale replays, same-version conflicts and newer revisions.

Direct SMART and Apple currently retain separate identities even for byte-identical resources. An uploaded Apple record cannot impersonate, overwrite or retract a directly authenticated Epic record. **Release gate for cross-source deduplication.** In the vault, match within a member on corroborated issuer base, patient, resource type, ID, revision and equal full resource content (canonical object-key ordering, preserve array order and clinical modifiers). Keep both evidence paths. Present and count a verified match once, preferring the direct fact. Rebuild that association from evidence in either arrival order. Once paired, respect direct corrections and withdrawals and hold divergent copies for reconciliation. Keep ambiguous origins or different resource IDs source-labelled. Never match by provider display name, date or lab value alone. Prove both arrival orders, disagreement, different patients and delayed withdrawals before enabling uploads.

## Hosted handoff and release

1. Add the closed hosted-execution pointer and runtime consumer first. Use the member-bound encrypted staging pattern in `apps/web/src/lib/device-sync/meal-photo-ingestion.ts`. Give clinical blobs their own purpose, opaque object key and retention policy. Wearable dirty markers require a Junction connection and their payload contract owns wearable summaries. The SMART retrieval route owns hospital credentials and egress. Neither owns this upload.
2. Web authenticates, checks individual member eligibility, current health consent, clinical opt-in and the same current named processor approvals required for new portal connections, then reads bounded bytes. Freeze first acceptance time and a keyed digest of exact body bytes. Encrypt off-transaction. Under the member lock, recheck session proof, generation, consent, suspension and pending deletion. Atomically reserve unique member/batch ID and append the pointer. Cap pending intake at 16 batches and 16 MiB per member. Serialize duplicate/conflicting submissions. Clean abandoned stages by ownership with a bounded expiry sweep. Postgres gets opaque keys, keyed digest, generation, status, timestamps and counts. Exclude FHIR bodies, origin hashes, patient IDs, anchors and bearer credentials from plaintext Postgres, workflow history, logs, analytics and errors.
3. The runtime proves the current member and write fence, decrypts the matching object, verifies its digest and calls the vault adapter with frozen `acceptedAt` and a live `assertCurrent`. Check authority again at publication and acknowledge only after the vault checkpoint is durable. On a crash, recover from the same immutable input and receipt. Delete staged bytes after acknowledgment. Keep operational receipts for a bounded replay window (proposed 30 days). Expired pending work must surface for replay from the unadvanced phone anchor.
4. Withdrawal or disable invalidates the enrollment generation, blocks new admission and drains, and clears staging and wakes through the existing revocation barrier and retention sweep. Suspension pauses processing. Regrant starts a fresh generation. Account deletion covers staging, receipts, mailbox residue and the encrypted vault. A local HealthKit deletion or stopping sync leaves previously imported evidence under the normal vault retention policy. Keep automatic texts and enrichment outside v1 until their consent and deduplication gates are proved.
5. Verify stale session/consent races, foreign receipts, concurrent uploads, crash after vault commit, expired stage, account deletion and cross-source reconciliation. Deploy readers and cleanup before Web admits work. Release iOS last. Disable new admissions first on rollback and keep consumers for admitted v1 data.
6. For App Review provide a working demo account or full demo mode with a synthetic chart and review notes that take the reviewer from permission through a visible imported historical result. Review on a device without a hospital login. Use Apple's simulator sample accounts for native permission and incremental tests, including adding a second sample account. Provide a working privacy policy and accurate Health data disclosures. [App Review guidelines](https://developer.apple.com/app-store/review/guidelines/) · [Simulator sample data](https://developer.apple.com/documentation/healthkit/accessing-sample-data-in-the-simulator)

## Product decision before launch

The proposed upload gate uses the portal flow’s versioned named processor approvals because imported facts become available to Murph. Confirm this policy for Apple Health, including members who only want to retain records. V1 keeps records with unsupported releases on the phone.

## Verification for this slice

Local verification passed for the clinical-records suite, the importer clinical records, documents and batch suites, and the vault clinical execution, enrichment, parent and document reread suites. The final v1 contract passed 25 wire tests and six temporary-vault integration tests. All three packages built and typechecked. Web admission, Swift execution, App Review and cross-source presentation remain follow-up proof.
Status: completed
Updated: 2026-12-01
Completed: 2026-12-01

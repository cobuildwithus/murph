# Present shared SMART and Apple Health records once

Status: completed
Created: 2026-12-02
Updated: 2026-12-02

## Outcome and design

In a member vault, the two import paths retain independent physical records and raw evidence. A completed hosted retrieval can corroborate Apple's explicit issuer hash, patient, case-sensitive FHIR type/ID, resource revision and complete original JSON content. Compare decoded object keys and strings, reject duplicate keys, and preserve array order, numeric tokens, metadata and modifiers. Require a comparable resource-supplied revision and a single admitted facet-free parent on each side. Manual imports, synthetic bases, unversioned records and old reserialized SMART pages supply no proof.

At import, use a bounded historical identity lookup including prior revisions and completed no-op units. Under the canonical lock append the immutable match witness, the new retrieval's manifest binding (including original-text representation version), and the unit's frozen presentation result to the existing clinical receipt alongside the event changes. Bind each witness to both lineages, corroborated identifiers, revision and the two manifest/page digests and locators. On cold restore re-attest only those named pages. Withhold the disputed Apple fact if its proof page is corrupt. Derive the current direct representative from current heads including replacements and tombstones. Certified warm queries read no raw pages. No separate association store or saved winner.

Count visible facts at the existing owners. Freeze additions, supersessions, retractions, lab contribution and review disposition separately from the filtered list of notice-eligible changes. Preserve source-local changes for mechanical replay. A direct document can supply a first visible fact even when its Apple counterpart was bookkeeping. Direct enrichment and its parent lifecycle remain independent.

| Sequence | First addition | Next import | Current fact |
| --- | --- | --- | --- |
| SMART then exact Apple | SMART 1 | Apple 0 | Direct with two evidence paths |
| Apple then exact SMART | Apple 1 | SMART 0 | Direct with two evidence paths |
| Verified pair then direct correction | Frozen | One usual correction | Corrected direct fact |
| Verified pair then direct withdrawal | Frozen | One usual withdrawal | None |
| Withdrawn pair then stale Apple | Frozen | Zero new facts | None |
| New authoritative reinstatement | Frozen | Usual direct change once | Reinstated direct fact |

Unverified mismatches, distinct origins and distinct IDs remain independently source-labelled. After proof, divergent Apple revisions remain private evidence for reconciliation. Physical edits/deletes always target the requested event. Member-authored revisions remain on that event, accessible through provenance/detail. The direct source supplies the displayed fact.

If two uncorroborated imports each reported an addition, a later proof-only import collapses the current view. Those earlier receipts retain their original counts. A base-less repeat of the exact witnessed revision contributes no change or review and supplies no new issuer proof.

## ReviewGPT plan review (2026-12-02)

1. **Accepted.** Keep the immutable witness and frozen outcome in the existing receipt. Bind no-op retrievals. Discover history once at import and re-attest named pages on cold reads.
2. **Accepted.** The shared event-source boundary owns presentation before filters, pagination, search and metrics. Include the independently exported kind reader, raw versus presented tolerant reads, Core assistant availability and Browser lookup aliases. Add proof receipt freshness and bump projection/replica generations.
3. **Accepted.** Match facet-free admitted parents only. Retain direct enrichment and existing facet lifecycle. Compute effects on actual facts.
4. **Accepted with the owner's admission decision.** The supplied production baseline is zero Apple enrollments, batches and charts. Keep the upload flag at 1 and hold the iOS release until Web and the serving worker/container converge. Check for zero enrollment rows immediately before release. An early enrollment invalidates this release premise and needs assessment. Exclude historical Apple repair, count reconstruction, unavailable-count handling and notification reconciliation.
5. **Accepted.** Use a presented exact-read adapter. Both exact and fallback mutation lookups resolve physical identity exclusively. Preserve physical member revisions through detail/provenance.
6. **Accepted.** New trusted hosted retrievals preserve validated original SMART text and version its representation in completed receipt bindings. Old pending units finish in their old format. Move the existing bounded attestation primitive to Core.
7. **Optional cut accepted.** Keep pre-witness disagreement independently source-labelled. The daily reviewer must consume the bounded filtered change reader for mixed runs as well as using visible changes for scheduling.

## iOS handoff

The separate iOS branch `claude/apple-health-records-base` implements the contract below and awaits merge. It passes the optional `HKFHIRResource.sourceURL` in memory from `MurphCompanion/HealthSync/HealthKitAppleHealthRecordsReader.swift` to `MurphCompanion/Core/AppleHealthRecords.swift`. Emit only the optional digest in the existing v1 chart object. The resource JSON remains the original resource. [Apple’s sourceURL contract](https://developer.apple.com/documentation/healthkit/hkfhirresource/sourceurl)

1. Derive a candidate for **each R4 record** from its own source URL, checked against the decoded JSON's exact `resourceType` and `id`. Require an absolute HTTPS URL with a host and no userinfo, query or fragment (reject even empty delimiters). The final two percent-encoded path segments must literally equal the case-sensitive type and ID. Reject trailing slashes after the ID, history suffixes, encoded separators standing in for that suffix, mismatches and missing URLs. Never derive the base from `subject.reference`, the bundle ID, portal name, OAuth URL, a redirect, or another record in the page.
2. Remove exactly that final `/<type>/<id>`. The server's `hashClinicalFhirBaseUrl` in `packages/clinical-records/src/index.ts` hashes the UTF-8 bytes of WHATWG `URL.origin + URL.pathname.replace(/\/+$/, "")` on the resulting base. Match its serialization: lowercase scheme and DNS host, ASCII/IDNA host as serialized, omit default HTTPS port 443, retain a non-default port, preserve case, internal slashes and the spelling of percent escapes in the serialized path. Remove **all** trailing path slashes. An origin-only base has no final slash. Never decode then re-encode the path, lowercase it, translate release/tenant segments, or hash Swift's whole resource URL. Use the percent-encoded path in Foundation. Where a native representation cannot reliably reproduce WHATWG (for example ambiguous dot/backslash paths or host serialization), omit the hash. Emit lowercase 64-hex SHA-256, unsalted, with no newline, hex prefix or JSON quoting.
3. Group the existing per-kind, per-enrollment batches by `(sourceBundleHash, patientIdHash, optional fhirBaseUrlHash)`, including a separate nil group. Omit a nil field from JSON. A record with a relative patient can still upload without a base. The bundle hash, chart counting key, body/resource limits and exact retry bytes stay as today. Never retrofit a different digest into a pending batch ID.
4. Keep `patientIdHash = lowercaseHex(SHA256(UTF8(barePatientId)))`, case-sensitive and unsalted. The base does not enter the patient hash. The required field is `patient` for AllergyIntolerance and Immunization and `subject` for the other admitted types. If the other field is present, validate both. Accept `Patient/<id>` with optional `/_history/<version>`, IDs/versions matching `[A-Za-z0-9.-]{1,64}`. The existing server also admits a lower-case `https://` absolute patient reference only when its own normalized base hashes to the independently derived explicit chart base. Swift may mirror that rule. Require an identical bare ID across references, reject surrounding whitespace, foreign/unknown-base absolute references and malformed/missing bindings. Leave ineligible records on the phone under the existing skip policy. No server validation relaxation.

Planning checks ran these vectors through Foundation/CryptoKit and checked the positive hashes against the repository's TypeScript functions. These synthetic vectors assume the resource carries the type and ID shown in its URL (the last row's resource is Observation/lab-8).

| HealthKit source URL | Normalized string to hash | SHA-256 |
| --- | --- | --- |
| `https://CHART.slateharbor.example:443/Interconnect/api/FHIR/R4/Observation/lab-8` | `https://chart.slateharbor.example/Interconnect/api/FHIR/R4` | `39f9b730b499abfa332f11315bca7b377357f103127a0381aad17878649b079c` |
| `https://gateway.slateharbor.example:8443/tenant%2D3/r4/Condition/k9` | `https://gateway.slateharbor.example:8443/tenant%2D3/r4` | `3c820fd31c3f0aa1507799b0510b0cfda713ef5f81655010554ccb4516dde66b` |
| `https://fhir.slateharbor.example/Procedure/p2` | `https://fhir.slateharbor.example` | `2d8147d9661aa06359047dea2f76e5ee53d7d81853270b732627700c59ad7276` |
| `https://chart.slateharbor.example/Interconnect/api/FHIR/R4/Observation/lab-8/_history/3` | Omit the field | — |

**Which base is corroborated.** Web hashes the selected directory `provider.fhirBaseUrl` verbatim at OAuth start, persists the hash and encrypted URL on the connection, verifies the pinned URL on reconnect, and sends `connection.fhirBaseHash` plus the patient hash derived from the decrypted authorized patient to the runner. The similarly named hash helpers in `control-plane.ts` and `provider-directory-store.ts` do not normalize. At `0d3762ebaa`, all 2,004 distinct bases in `provider-directory.v2.json` already equal the shared helper's normalized string. The 1,316 Epic entries share 780 distinct bases, all ending in case-insensitive `/FHIR/R4`, with deployment-specific prefixes. Oracle includes `/r4/<tenant>`. The separate athena production directory policy requires the practice, brand and chart-sharing-group path before `/fhir/r4`. Test this parity at directory admission. Preserve previously pinned connection identities if a legacy string fails parity.

An Apple resource from the same Epic R4 deployment will match if the **whole** base string agrees. Epic publishes distinct DSTU2 and R4 endpoints even for its own sandbox. Apple documents an optional resource URL, with no guarantee it uses the same hostname, gateway, path or release as Murph's registration. There are no paired production uploads in the supplied release state from which to estimate how often the bases agree. Keep different hosts, paths, releases and tenants distinct. Seek any future alias proof separately with evidence from the issuer. [Epic endpoint examples](https://fhir.epic.com/Documentation?docId=patientfacingfhirapps&section=AutomaticClientDistribution) · [Epic FHIR base and OAuth issuer](https://fhir.epic.com/Documentation?docId=fhir)

## Owners and verification

- Clinical contracts and Web retrieval. Pin source representation across retries. Test precision, duplicate decoded keys, modifier and array differences, patient/base mismatches, old SMART checkpoints and manual imports.
- Core and vault use cases. Share manifest/page attestation, discover and commit witnesses atomically, freeze counts on no-op/retry. Exercise both orders, late first match after correction/withdrawal, stale replay, reinstatement, nil-base then explicit-base no-op, panels, multicomponent labs, bookkeeping and enriched documents. Test staged-only, committed-before-ack and checkpoint replay, restore without caches and a corrupt named page.
- Query, Core history and Browser. Resolve before kind/date filters and downstream derivation. Test full, kind, tolerant/raw, exact, search, laboratory, metric, journal, summary and Browser parity including cross-kind changes and old-ID lookup. Verify actual assistant snapshot availability. Measure bounded discovery and zero raw reads on warm certified queries.
- Vault commands. Exercise real edit and delete by former Apple ID, including cleared source references and stale expected revisions. Check the direct fact and lifecycle after every mutation.
- Runtime and assistant. Publish frozen deltas through SMART checkpoints and Apple's silent post-checkpoint ack. Route mixed daily reviews through the filtered current-head reader, and keep duplicate-only imports silent. Exercise the actual reviewer and the Web batch receipt, source list, completion/removal and browser connection DTOs.
- Verify affected packages with focused Vitest and typechecks plus the real assistant journey. Keep synthetic proof private. Record only pass/fail, timing and counts. Update clinical intake and vault layout contracts with the implementation.

## Deploy order

Keep the unshipped iOS client held. Deploy the compatible Cloudflare runner/container and worker first. Verify both serving revisions, then deploy Vercel Web. The old runner at `39ca394fca` and the old worker port both parse the run descriptor with a strict schema. A probe of that revision rejected the new field and accepted the old shape. The new reader accepted both shapes. Web pins original-token evidence for newly created SMART runs at its deployment. Confirm old warm containers have drained before enabling that writer. Runs admitted earlier finish with their old bytes. An old SMART page can be corroborated only after a new eligible retrieval supplies original evidence. Rehearse two-source import through checkpoint and Web in a synthetic environment. Before releasing iOS, confirm the serving versions and run the read-only aggregate `SELECT count(*) FROM apple_clinical_enrollment`, expecting zero. Keep `MURPH_APPLE_CLINICAL_UPLOAD_ENABLED=1`.

An upload processed by an old runner can record two physical additions, surface the duplicate and send an unfiltered direct review. A new runner with old Web can preserve Apple evidence, but earlier SMART runs still lack original-token proof. Either early admission invalidates the zero-Apple launch premise. Hold the release and assess affected work before proceeding. After first admission, retain compatible readers for admitted work. Production release and the iOS merge belong to their respective owners.

## Implementation handoff

Core extends the existing per-shard event identity index and caches receipt metadata by file identity. Initial discovery probes the affected resource/revision buckets. Cold work includes indexing member ledger and receipt shards. Raw comparison opens only candidate pages. On restore the immutable witnesses name the exact pages to check. Warm projections require zero raw FHIR page reads. Corrupt proof withholds the Apple record through both direct withdrawal and live exact lookup.

The owning changes are in Clinical Records' original-token comparator, Web's stored plan and page transport, Vault Use Cases' clinical importer and exact readers, Core's ledger, receipt and history readers, Query's vault source and Browser replica, Assistant Runtime's checkpoint and silent ack, and Assistant Engine's snapshot and daily reviewer. Executable release cases live in `apple-health-clinical.test.ts`, `hosted-runtime-clinical-records.test.ts`, the Web intake/retrieval tests, `clinical-change-notification.test.ts`, and the focused mixed-review Codex journey. Tests use synthetic charts and count physical, displayed and published effects independently.

The local gate exercised both arrival orders through the real import adapters, checkpoint fence, Web batch receipt and companion Sources. Discovery read two candidate pages with eight unrelated retrievals present. Warm queries read zero raw pages, including a certification test with 2,049 resource pairs. All 981 focused Vitest cases and all nine owner typechecks passed. The separate live Codex mixed-review journey read only the newly visible synthetic result. Scenario integrity, focused Web lint, documentation drift and the complexity check passed.

Candidate review found that the private availability refresh could perform a full witness and raw-page scan between foreground budget checks. It now collects physical Apple parent IDs during the existing event-ledger walk and checks the receipt index under that same budget. A cold 96-unit synthetic history yields at the configured cutoff. Availability opens zero raw pages, including after withdrawal. The existing background refresh completes deferred work.

Production deployment, the zero-enrollment check and release of the native client remain with the release owner.
Completed: 2026-12-02

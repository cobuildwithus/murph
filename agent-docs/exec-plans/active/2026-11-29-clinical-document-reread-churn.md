# Clinical document reread churn and member messages during a rebuild

## Problem

A production reimport on 2026-11-29 changed nothing at the provider, yet the
runtime spent about 75 minutes rewriting facts.

- Evidence from the member's own vault export:
  - The raw FHIR pages from the 11-25 and 11-29 retrievals are identical for all 976 resources once `meta` is excluded.
  - That provider sends no `meta` at all, so every revision is the retrieval's `fetchedAt`.
- The import still superseded 118 parent records:
  - 57 `fhir_document_reference` notes
  - 43 `fhir_diagnostic_report` notes
  - 18 `clinical-document-receipt` notes
- The only fields that differ from each prior revision are `externalRef.version` and `evidence[].rawRef`.
- Superseding those parents invalidated 1,121 derived facets.
- Enrichment then reapplied the same cached proposals, one canonical write each, at about 12 writes a minute. That filled the clinical receipt budget twice.
- Earlier imports show the same pattern:
  - 11-25: 660 superseded
  - 11-28: 105 superseded and 573 retracted
- With daily syncs, this churn repeats every day.

Cause in code:
- `retrievalRevision()` in `packages/importers/src/clinical-records/index.ts` never claims a retrieval revision for a resource with a downloaded attachment. The comment there says "their parents take a revision per retrieval so derived document facts stay bound to the bytes they came from".
- So `confirmUnchangedClinicalSources` (vault-usecases) never gets the chance to prove those parents unchanged. Core then always supersedes them, and `invalidateOlderEventImportFacets` tombstones their facets.

A second, separate defect made it member-visible:
- A member message waited 17 minutes behind the rebuild.
- `settleClinicalPlanning()` waits `while (planning) await planning`.
- A cached backlog plans again after every apply, so planning is almost never idle. The main loop sat in that wait, which ignores the runtime wake signal, until the receipt budget filled and applies stopped.
- The scheduler woke the runner three times. Each wake was accepted, but none was serviced until then.

## Part 1: do not let planning hold off member messages (implemented)

`HostedClinicalEnrichmentController.settlePlanning(settled?)` stops waiting once `settled()` is true. `hosted-runtime.ts` passes `() => runtimeStateDirty`.

- The wait exists so a quiet start does not release while planning is about to start a unit, which marks the runtime dirty first.
- Once the runtime is dirty, the release decision (`mayFinishRuntime`) already refuses to release. So the wait has nothing left to protect.
- The loop then reaches the existing wake-aware waits and services the message.
- At a checkpoint, a planning round still in flight is harmless:
  - Planning only reads.
  - `pauseAndRequeue` stops units from starting.
  - Resume plans again.

New test `test/hosted-runtime-clinical-apply-foreground.test.ts`:
- **Busy planner:** 400 cached units, with a message arriving after 32.
  - Before the fix, it was answered only after all 400.
  - After the fix, it is answered within a few units.
- **Apply chain:** a second case covers the plain apply chain and passes either way.

## Part 2: keep unchanged documents and their facts (implemented)

Second finding from the vault export:
- 105 of the 118 documents downloaded byte-identical bytes on both reads.
- The other 13 are XML clinical summaries whose bytes differ on every download. Every difference is an attribute stamped at generation: document and section `id`, `versionNumber`, author `time` and document `effectiveTime`. The text is identical.
- Those 13 caused 548 of the 1,694 facet writes on 11-29.
- So proof by bytes alone would leave a third of the churn.

Rule: a later read of a document parent keeps the active record only if all of these hold:
- The resource itself is unchanged. The existing digest excludes `meta`.
- Each attachment this retrieval downloaded has the same original bytes as the attachment the active record's retrieval downloaded at the same position.
- Or, for a text document, it has the same `readClinicalAttachmentText` output. Enrichment's text preparation reads only that text, so markup attributes never reach the model. PDFs and images need equal bytes.
- An attachment that failed to download this time is not compared. That matches today, where the record's own content then decides.

Anything unproven keeps today's behavior: supersede, invalidate, re-derive.

1. **Importer.** `retrievalRevision()` now claims the mark for downloaded-attachment parents too. The claim is only a claim. Stripping it reproduces today's decision exactly, and the only production caller runs the proof first.
2. **vault-usecases `confirmUnchangedClinicalSources`.**
   - `sameSources` also runs `keptClinicalAttachments`.
   - The old attachments come from the attested manifest beside the active record's evidence page; the new ones from this retrieval's manifest.
   - Text is read through `readClinicalStoredDocument`, so minimized storage is honored.
   - It returns the proven later reads as `kept: { recordId, attachments }`.
3. **Import result.** Core lists every record it writes in `eventIds` and `retractedEventIds`.
   - A proven later read whose record id is in neither list was kept.
   - Its attachments become `keptDocumentAttachments`, each with its manifest position and the kept original sha256 and media type.
   - If core supersedes anyway, for example after a rendering change, the document is not reported kept and re-derives as today.
4. **Enrichment.**
   - The runtime passes `keptAttachments` to `enqueueClinicalEnrichment`. It is stored on the job only when non-empty.
   - The planner and the cursor skip a kept attachment's page when an extraction cache entry exists under the kept document's identity: sha256, media type, page and clinical date. The cursor counts that page's records as existing and finishes the page with no apply and no canonical write.
   - A page without such an entry extracts as usual. Its facets bind to the later read, which core accepts beside the older parent (`assertEventImportParentRevision` rejects only an older `sourceParent`). So a document whose earlier extraction never finished still gets its facts.
   - There is no canonical lookup in enrichment. `findEventsByExternalRefs` scans the whole ledger, which is about 80,000 rows in this member's vault, so the decision is made once at import instead.

5. **Structured sources.** Proving documents unchanged was not enough on its own.
   - Replaying the member's stored 11-25 retrieval as a later read left 0 superseded and 0 extractions, but the job still re-applied all 478 structured sources (FHIR resources whose narrative enrichment reads).
   - Their source notes were already kept by the existing proof, and each cached proposal matched facts that already existed. So each apply wrote only an empty change receipt, after two full ledger scans (attestation and apply).
   - That took 11 minutes locally, and about 40 minutes at the production rate observed on 11-29, every sync.
   - Now the kept list covers every proven later read, not only documents, and names each FHIR source note's resource label. The import leaves a structured source out of `structuredEnrichmentSources` when its note was kept and its single-page extraction is cached under the same text digest and clinical date the cursor uses.
   - A changed resource supersedes its note, so it is not kept and is read again. So is a kept one whose earlier extraction never finished.
   - The job schema does not change for this part.

Rejected alternatives:
- **Read the canonical parent from the planner.** That means a full ledger scan per attachment per planning round.
- **Mark facet decisions as retrieval rereads so core skips identical facets.** Every page would still write an empty change receipt, filling the receipt budget, and XML pages would still call the model.
- **Key the extraction cache by text digest.** It saves the model call but not the apply writes, and it changes the cache identity.

## Failure modes considered

- **Bytes changed but the resource did not** (the Binary changed behind the same URL): the digest or text differs, so the record supersedes and the facts re-derive. Tested for HTML and for regenerated XML with changed text.
- **The active record's evidence manifest is missing or fails attestation:** the proof throws, so the record supersedes (today's behavior).
- **Previously unavailable, now downloaded:** there is no earlier download to compare, so the record supersedes. Tested.
- **Earlier extraction never finished:** no cache entry exists under the kept identity, so the page extracts and binds to the later read. Tested.
  - A kept page whose cached proposal exists but whose earlier apply was later held keeps no facts until the document changes.
  - Before this change, every reimport re-derived it.
- **A crash between import and enqueue:** the replayed import returns no kept list, so that one job re-derives as today.
- **Two live records sharing a label:** the structured skip keys on the source note's first evidence label and only counts FHIR source notes. The member's ledger has 725 live source records and none shares a first label with another. A mismatch could only leave a source in the job, which is today's behavior.
- **Mixed deploys:**
  - New readers accept old jobs.
  - Old readers fail closed on a job that carries `keptAttachments`, without changing it. That can only happen during a rollout or a rollback.
  - Raw evidence and canonical shapes are unchanged.

## Expected effect

On the member's 11-29 data:
- 0 parents superseded and 0 facets retracted, because all 118 documents prove unchanged.
- Enrichment skips every page with a cached extraction, with no model call and no canonical write.

A real document change re-derives that document only.

## Verification

- `packages/vault-usecases/test/clinical-document-reread.test.ts` runs through the real `importClinicalFhirSnapshot`:
  - **Same bytes and regenerated XML with the same text:** kept, nothing planned, the job completes with one existing record, and facts are unchanged. These cases fail with the importer change reverted.
  - **Changed text (HTML and XML):** superseded and rebuilt.
  - **Newly downloaded:** superseded.
  - **Unfinished earlier extraction:** kept, and extracts again.
- `clinical-enrichment-parent.test.ts` now imports through the same proof. Its changed-PDF case still supersedes.
- The same file covers structured sources: kept and cached means left out of the job with facts unchanged; changed or never extracted means read again. The keep case fails with the filter disabled.
- Importers 791 and vault-usecases clinical 149 tests pass. Runtime clinical suites pass and the runtime typechecks.
- Replay of the member's stored 11-25 retrieval as a later read, on a local copy of their vault: 0 superseded, 0 retracted, all 137 downloaded files kept, 0 pages to extract. See the PR for the structured-source count.

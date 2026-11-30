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
- `retrievalRevision()` in `packages/importers/src/clinical-records/index.ts` never claims a retrieval revision for a resource with a downloaded attachment.
- So `confirmUnchangedClinicalSources` (vault-usecases) never gets the chance to prove those parents unchanged. Core then always supersedes them, and `invalidateOlderEventImportFacets` tombstones their facets.

A second, separate defect made it member-visible:
- A member message waited 17 minutes behind the rebuild.
- `settleClinicalPlanning()` waits `while (planning) await planning`.
- A cached backlog plans again after every apply, so planning is almost never idle. The main loop sat in that wait, which ignores the runtime wake signal, until the receipt budget filled and applies stopped.
- The scheduler woke the runner three times. Each wake was accepted, but none was serviced until then.

## Part 1: do not let planning hold off member messages

The wait has two jobs:
- It keeps a quiet start from releasing while planning is about to start a unit, which marks the runtime dirty first.
- It lets cached applies share one checkpoint.

The fix:
- `settlePlanning(settled?)` stops waiting once `settled()` is true.
- `hosted-runtime.ts` passes `runtimeStateDirty && wake`. Here `wake` means a wake is waiting, or one arrived since the wait began.
- A dirty runtime cannot release, so ending the wait then is safe. The loop goes on to its wake-aware waits and takes the message.
- Without a wake, the wait keeps batching as before.

How the wake is read:
- `RuntimeWakeSignal.wokenSince(mark?)` is a new optional, non-consuming read.
- It also sees a wake that another waiter, such as the browser-vault refresh, has already taken.
- `RuntimeWakeSignal.onWake(listener)` is a new optional, non-consuming subscription.
  - One planning round can read a long source list: the extraction planner attests every structured source of every pending job.
  - So when a wake fires while the runtime is dirty, the wait ends mid-round.
  - Planning only reads, so the round carries on and starts its units as usual.

The first version of this fix ended the wait as soon as the runtime was dirty. That split checkpoint batching: two `hosted-runtime-workspace-entrypoint-clinical-checkpoint` tests took more snapshots. Origin/main passes those tests, and so does the wake-gated version.

Tests:
- `test/hosted-runtime-clinical-apply-foreground.test.ts` runs a busy planner with 400 cached units and a message that arrives after 32.
  - The test counts an answer only after the runtime imports the message.
  - Without the fix, the message is imported and answered after all 400. With the fix, it is answered within a few units.
- A second foreground test holds one planning round open after the runtime is dirty. The message must be answered before the round finishes.
  - Without the interruption, the answer waits out the whole round.
- `test/hosted-runtime-wake-woken-since.test.ts` covers the non-consuming read.

## Part 2: keep unchanged documents and their facts

The importer now claims the retrieval-revision mark for downloaded-attachment parents too. The claim is only a claim: stripping it reproduces the old decision exactly, and the only production caller runs the proof first.

`confirmUnchangedClinicalSources` keeps a later read of a document parent only when all of these hold:
- **The resource is unchanged.** The existing digest excludes `meta`.
- **Each downloaded attachment has the same original bytes.** The comparison is against the attachment the active record's retrieval downloaded at the same position, on the same cited page. Matching uses `parentPageSha256`, so two revisions of one resource in one earlier retrieval stay apart.
- **The active record is a live record of the same kind and note type, and this read is an upsert.**

Anything unproven strips the mark: supersede, invalidate, re-derive, as before.

The import result lists each record core actually kept: a proven later read whose record id is in neither `eventIds` nor `retractedEventIds`. Its attachments become `keptDocumentAttachments`, each with its manifest position and the kept revision.
- A replayed import rebuilds this list from its saved receipt.
  - The committed run wrote every later read it could not prove, so a later read it left unwritten kept the earlier record.
  - The replay binds to that record's revision even if a member has since deleted it. Core then refuses the facts (`EVENT_SOURCE_PARENT_WITHDRAWN`) instead of admitting them at a revision that was never imported.
- The runtime stores the list on the enrichment job as `keptAttachments`.

In enrichment:
- A kept attachment's parent binds to the kept revision, so its facets have the same identities the earlier read produced. Core later invalidates them when that parent changes.
- Equal bytes mean the ordinary extraction cache already holds the earlier proposals, so there is no separate kept-cache path.

### Why not equal text

The first version also accepted equal extracted text. That covered the 13 XML summaries whose bytes change at every download, through generated attributes only. Review showed it is unsafe:
- A single-window text extraction gets the original file path with shell access (`clinical-document-extraction.ts`), so attribute values can reach the model.
- The embedded-media coverage warning reads raw bytes (`clinical-enrichment-document.ts`).

So those 13 documents, with 37 extraction pages, still re-derive on every sync. A follow-up could normalize only verified volatile header metadata.

## Part 3: finish cached pages whose facts are already live

Proving parents unchanged leaves enrichment work behind:
- A replay of the stored 11-25 retrieval still re-applied all 478 structured sources (FHIR resources whose narrative enrichment reads) and the kept documents' cached pages.
- Each apply commits the accepted job and an empty change receipt: two canonical writes after the ledger reads.
- That took 11 minutes locally, and about 40 minutes at the production rate observed on 11-29.

When the cursor finds a cached proposal, it now runs the apply's own planner (`planClinicalEnrichmentPage`) as a dry run against current canonical facts.
- **It finishes the page without an apply** when it would write no fact. Its facts may be live under the parent revision, only match another source's fact, or be held.
  - It counts existing and held facts, records the holds on the job as the apply would, clears retry state and yields `advance`.
  - An apply of such a page would write only an empty receipt.
- **Otherwise it takes the ordinary apply.**
- The first version still applied held and overlap-only pages. On the replay that left 128 empty receipts per unchanged sync, about 10 minutes of background writes at the 11-29 rate.

Because the check reads current facts, these cases still apply:
- A page whose facts were removed since the earlier apply.
- A page the job itself just extracted.
- A page whose overlapping source was withdrawn, since overlap is checked against current facts.

Facet identity includes the parent revision, so a page whose parent changed never finishes early.

A parent bound to an earlier read (a kept document, or a structured source bound to its earlier active revision) may have facts a member changed:
- The planner looks for each fact on its own day first.
- For such a parent, facts not found there get one batched ledger lookup by identity, deleted records included, before the overlap check.
- A fact a member moved to another day, or deleted, counts as existing and stays as they left it.
- Without this, a moved fact conflicts at the same revision and stalls the job, and a deleted one commits an empty receipt and then fails readback.
- A new revision has no earlier facts, so it skips the lookup.

The job schema change is only `keptAttachments: { attachmentIndex, revision }[]`. It is written only when non-empty.

## Review

ReviewGPT was waived by the owner on 2026-11-29. A read-only Codex bug hunt (c7, gpt-6.2-astra) reviewed commits 8b8387adb4, ad54089e2d and 14838f8cd2. Each finding and its outcome:

1. **Blocker: a kept page could skip its own first apply.** A cache entry written by this job's own extraction was taken as proof the facts existed. *Accepted.* The kept-cache skip was removed, and the dry run now requires the facts to be live. Tested through the production planner path (`planClinicalExtractionUnits`, then `saveClinicalExtraction`, then the cursor).
2. **Blocker: equal stripped text can hide a changed value.** *Accepted.* Byte equality only, as described above.
3. **Blocker: facts could publish under a replaced or withdrawn parent.**
   - *Accepted.* Keeps are limited to live same-kind upserts, and kept facets bind to the kept revision.
   - A withdrawn document's reread is now retracted again at the later revision, and its job holds. Tested.
   - Out-of-order delivery of an older retrieval was not chased further: batches import in order per run.
4. **Major: a kind replacement reported the old parent as kept.** *Accepted.* Same kind and note type are required.
5. **Major: attachment comparison could pick the wrong earlier page.** *Accepted.* Matching is scoped to the cited page's `parentPageSha256`.
6. **Major: regenerated XML could re-extract under new hashes, and replay loses the kept list.**
   - *Accepted.* Byte equality removes the new-hash keep.
   - A replayed import reconstructs the kept list.
7. **Major: one cursor call could drain a whole cached PDF.** *Accepted.* A finished page now yields `advance`.
8. **Minor: one slow planning round still delays a wake while the runtime is clean.** *Partly accepted.* The wake check runs between rounds. A clean start can wait at most one planning round. Making a round itself interruptible would change the release decision, so it is left as is.
9. **Minor: rollback stalls jobs that carry `keptAttachments`.** *Accepted as the rollback floor.* Old strict readers fail closed on those jobs without changing them, and retry until a current reader returns.
10. **Minor: two tests passed for the wrong reason.** *Accepted.*
    - The changed-text tests now assert the corrected stored value.
    - The foreground tests require the message to be imported.

### Re-check of the rework

A second read-only Codex pass reviewed commit 0568f3adfb. Each finding and its outcome:

1. **Blocker: a replayed import could publish facts under a deleted parent.** The import commits, the process stops before enqueueing enrichment, and the member deletes the kept parent. The replay then saw no live record, bound to the unimported later revision, and core admitted it beside the tombstone. *Accepted and fixed* as described in Part 2. Tested.
2. **Blocker: a later SUBSETTED document with inline bytes can publish facts beside an earlier tombstone.** Attachment admission checks only the document's own status. *Pre-existing, not fixed here.* This PR does not touch the importer's review-only path for SUBSETTED resources or attachment admission, and main behaves the same. Recorded as a follow-up.
3. **Major: a fact a member corrected to another day or deleted breaks an unchanged reread.** *Accepted and fixed* by the identity lookup in Part 3. For structured sources this was already reachable on main. Tested for a deleted document fact, a moved document fact and a deleted structured fact.
4. **Major: one planning round can still delay a wake for a whole cached backlog.** *Accepted and fixed* by the wake interruption in Part 1. Tested.

The pass also confirmed four things:
- The no-meta DocumentReference, DiagnosticReport and receipt cases all pass the live-record rule.
- The dry run isolates job changes on its clone.
- A no-op finish saves the verified ids and cursor.
- Nothing downstream depends on an empty page receipt.

## Failure modes considered

- **Bytes changed but the resource did not** (the Binary changed behind the same URL): the record supersedes and the facts re-derive. Tested for HTML and for regenerated XML, with and without changed text.
- **The active record's evidence manifest is missing or fails attestation:** the proof throws, so the record supersedes.
- **Previously unavailable, now downloaded:** there is no earlier download to compare, so the record supersedes. Tested.
- **Earlier extraction never finished, or its facts are gone:** the dry run finds them missing and the page applies, bound to the kept revision. Tested for documents and structured sources.
- **Held or overlap-only pages:** these finish without an apply, with the same counts and hold reasons the apply records. No consumer reads an empty enrichment receipt. Tested for a held structured reread and an overlapping second parent.
- **Mixed deploys:**
  - New readers accept old jobs.
  - Old readers fail closed on a job that carries `keptAttachments`, without changing it.
  - Raw evidence and canonical shapes are unchanged.

## Expected effect

Measured by replaying the member's stored 11-25 retrieval as a later read on a local copy of their vault. See the PR for the counts.
- The 105 documents with byte-identical files are kept, along with their facts.
- The 13 regenerated XML summaries re-derive, as before.
- Structured sources and kept documents whose facts are live finish without an apply.

## Verification

`packages/vault-usecases/test/clinical-document-reread.test.ts`, through the real `importClinicalFhirSnapshot`:
- **Same bytes:** kept with its revision, nothing planned, and the job finishes without an apply. Facts are unchanged.
- **Kept, extraction finished only after the reread (worker path):** the page applies and binds to the kept revision.
- **Changed text, and regenerated XML with or without changed text:** superseded and rebuilt with the new value.
- **Withdrawn document reread:** not kept, the job holds, and no live facts remain.
- **Newly downloaded:** superseded.
- **Structured source:** kept and live finishes without an apply; kept with a held fact finishes without an apply and keeps the hold; changed reads again; extraction finished only after the reread applies.
- **Replayed import:** binds a kept document to the kept revision; when the member deleted the parent before the replay, no facts are published.
- **Member changes:** a deleted document fact stays deleted, a moved one stays on its new day, and a deleted structured fact stays deleted. Each reread finishes without an apply.

Each new rule was disabled in turn, and its tests failed:
- the no-op finish
- the live-facts requirement
- the held-page finish
- kept-revision binding
- the live-record rule
- the replay rule
- the identity lookup, for documents and for structured sources
- the wake interruption

Updated tests:
- `clinical-enrichment.test.ts` and `clinical-structured-enrichment-flow.test.ts` now expect identical rereads to finish without an apply.
- The overlap test (same bytes under a second parent) and the structured hold tests now expect a page that writes no fact to finish at the cursor, with the same counts.

Suites:
- vault-usecases: the clinical suites pass. The one other failure, `experiment-progress-metric-projection`, also fails on origin/main.
- importers: all tests pass.
- assistant-runtime: the clinical, checkpoint, workspace-runner, system-recording, system-mailbox, entrypoint and wake suites pass.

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
- `hosted-runtime.ts` passes `runtimeStateDirty && (wake || member work)`.
  - `wake` means a wake that may bring input is waiting, or one arrived since the wait began.
  - `member work` means the latest foreground pass left work a member is waiting on (`hostedPassHasMemberAwaitedWork`). An import can consume the member's wake before the wait starts, and the answer comes only after the next checkpoint.
- A dirty runtime cannot release, so ending the wait then is safe. The loop goes on to take or answer the message.
- Otherwise the wait keeps batching as before.
- The runtime's own progress does not count. The clinical controller's state mutations and workspace system-work completions (device sync, clinical sync, clinical apply) notify with `internal: true`. That wakes the loop as before, but `wokenSince` and `onWake` ignore it. A consumed notification carries `internal` when every wake it coalesced was internal, and the idle-maintenance and workspace-runner re-notify paths keep it.

How the wake is read:
- `RuntimeWakeSignal.wokenSince(mark?)` is a new optional, non-consuming read.
- It also sees a wake that another waiter, such as the browser-vault refresh, has already taken.
- `RuntimeWakeSignal.onWake(listener)` is a new optional, non-consuming subscription.
  - One planning round can read a long source list: the extraction planner attests every structured source of every pending job.
  - So once the runtime is dirty, the wait ends mid-round on work that cannot wait: a wake that may bring member input, member work a foreground pass left, or a due durable effect such as a delivery.
  - Planning only reads, so the round carries on and starts its units as usual.
  - The wait checks again on each wake and on each piece of background progress, so a wake that came while the runtime was clean still ends the wait once progress dirties it.
  - Member work is tracked across passes. A pass that ran no assistant phase settles nothing, so earlier work carries through it. A checkpoint publishes what was answered, so only work still owed stays: a scheduled answer, a failed reply, or a retryable blocked message.

The first version of this fix ended the wait as soon as the runtime was dirty. That split checkpoint batching: two `hosted-runtime-workspace-entrypoint-clinical-checkpoint` tests took more snapshots.

The wake-gated version passed those tests at low load, but not under CPU load. A backlog's own applies and system-work completions notify the wake signal, so under load a self-wake arrived mid-round and ended the wait.
- Under a 6-process stress of that test file, it failed 6 of 6 runs.
- The merge base passed 4 of 4 at load 340 to 650.
- With only the wait reverted, it passed 3 of 3.
- Calls were traced by instrumenting `notify`: the clinical controller, system-work completion and an idle-maintenance re-notify.
- After the internal-wake fix, it passed 12 of 12 under the same stress.

Tests:
- `test/hosted-runtime-clinical-apply-foreground.test.ts` runs a busy planner with 400 cached units and a message that arrives after 32.
  - The test counts an answer only after the runtime imports the message.
  - Without the fix, the message is imported and answered after all 400. With the fix, it is answered within a few units.
- `test/hosted-runtime-clinical-enrichment-controller.test.ts` ends a planning wait mid-round: a first check finds nothing to yield to, and a later one does, while the round is still planning. With a one-shot check, as in the first version, it fails.
- `test/hosted-runtime-wake-woken-since.test.ts` covers the non-consuming read. It also covers an internal wake: it wakes the loop, is not reported, keeps `internal` through a re-notify, and counts as input once coalesced with input. With internal wakes counted as input, that test fails.
- `test/hosted-runtime-workspace-entrypoint-progress-generation.test.ts` recognized a system-work completion by a `notify()` with no argument. Completions now notify with `internal: true`, so its hook matches that instead. The runtime's behavior there is unchanged.
- An earlier foreground test held one planning round open with a message. Once it had to hand the member's own staged input to the assistant, it also passed on origin/main and with the guard always false, so it was dropped.
- A foreground test with only internal wakes during a long round did not detect counting them as input: the next checkpoint does not fall inside the round. So it was dropped. The stress result above is the evidence for the wiring, and the checkpoint tests keep guarding it under load.

## Part 2: keep unchanged documents and their facts

The importer now claims the retrieval-revision mark for downloaded-attachment parents too. The claim is only a claim: stripping it reproduces the old decision exactly, and the only production caller runs the proof first.

`confirmUnchangedClinicalSources` keeps a later read of a document parent only when all of these hold:
- **The resource is unchanged.** The existing digest excludes `meta`.
- **Each downloaded attachment has the same original bytes,** or is a clinical document summary whose copy differs only in what its renderer restamps (see below). The comparison is against the attachment the active record's retrieval downloaded at the same position, on the same cited page. Matching uses `parentPageSha256`, so two revisions of one resource in one earlier retrieval stay apart.
- **The active record is a live record of the same kind and note type, and this read is an upsert.**

Anything unproven strips the mark: supersede, invalidate, re-derive, as before.

The import result lists each record core actually kept: a proven later read whose record id is in neither `eventIds` nor `retractedEventIds`. Its attachments become `keptDocumentAttachments`, each with its manifest position and the kept revision.
- A replayed import rebuilds this list from its saved receipt.
  - The committed run wrote every later read it could not prove, so a later read it left unwritten kept the earlier record.
  - The replay binds to that record's revision even if a member has since deleted it. Core then refuses the facts (`EVENT_SOURCE_PARENT_WITHDRAWN`) instead of admitting them at a revision that was never imported.
- The runtime stores the list on the enrichment job as `keptAttachments`.

In enrichment:
- A kept attachment's parent binds to the kept revision, so its facets have the same identities the earlier read produced. Core later invalidates them when that parent changes.
- Equal bytes mean the ordinary extraction cache already holds the earlier proposals, so there is no separate kept-cache path. A restamped summary keeps the earlier download's hash on its kept attachment (`sha256`), and the extraction cache key and facet identity use that hash, so the same lookup finds them.

### Why not equal text

The first version also accepted equal extracted text. That covered the 13 XML summaries whose bytes change at every download, through generated attributes only. Review showed it is unsafe:
- A single-window text extraction gets the original file path with shell access (`clinical-document-extraction.ts`), so attribute values can reach the model.
- The embedded-media coverage warning reads raw bytes (`clinical-enrichment-document.ts`).

### Regenerated clinical document summaries

The 13 summaries were compared pairwise across two downloads, using element paths and counts only. Structure, narrative text and every entry, including entry ids, were identical. Only these attributes differed:
- the document's own `id`, `versionNumber`, `effectiveTime`, `author/time` and `legalAuthenticator/time`, and `relatedDocument/parentDocument/versionNumber` (all 13)
- `documentationOf/serviceEvent/effectiveTime/high` (1 of 13)
- section `id` and one entry `act/id` (47 in all)

The rule applies only when both downloads came from Epic's generated-summary query (`document-references-summaries`, category `summary-document`). That query's documents are generated again on each download. A stored document from any other query changes its bytes only when edited, so it compares by bytes even when its stamps alone moved. Part 6 adds the notes query's HTML and RTF renderings, with their own narrower rule.

`clinicalDocumentContentDigest` (`clinical-document-content.ts`) hashes an HL7 v3 `ClinicalDocument` with only those stamps blanked, and each one only with evidence that it is a stamp:
- **Ids:** the document's `id@root` and each top-level section's `id@root`, when shaped as an OID or UUID, without `extension`, and occurring nowhere else in the document, so not a reference target. The reference check decodes numeric character references and ignores case. A document with more than 32 such ids compares by bytes, which bounds that check. Entry ids, device ids and references are compared.
- **Versions:** `versionNumber@value` and the parent document's, as digits.
- **Times:** the document's `effectiveTime@value`, as a timestamp, and `author/time` and `legalAuthenticator/time` only when equal to it or, as whole seconds in the same offset, up to a minute after it (Part 6). In all 26 real copies they were equal. `serviceEvent/effectiveTime/high` is compared: it never equalled the copy's time, and in a procedure note it is the procedure's end.

Everything else is compared: narrative, every other attribute, comments, CDATA, processing instructions and embedded media. Blanking is by position, so no retained value is rewritten. A removed stamp hashes as `<`, which no attribute value can contain, so it never equals a literal value such as an empty time. Anything outside a strict shape has no digest and compares by bytes:
- not UTF-8, or a charset other than UTF-8
- another root, or no HL7 namespace
- a default-namespace change below the root
- unbalanced or mismatched qualified tags
- a stray `<`, or `<` or `>` in an attribute value (so a tag-stripping text extraction sees the same text from equal digests)
- any DOCTYPE
- a duplicate attribute

This is narrower than the rejected text rule. An extraction that reads the raw file can still see the blanked values. They are only the copy's ids, version and generation time, and an author time a model might take from them is the time this copy was generated. Every blanked value is digits, dots, hex or dashes, so it cannot change the stripped text or the media coverage check.

On the member's 13 pairs, 11 compare as unchanged. The other two re-derive: one moved its covered period's end, and one changed an entry id.

Chains stay anchored: a kept record keeps its first retrieval's evidence, so every later copy is compared with that first download and keyed by its hash.
- A replay proves the keep again with the same proof as the import, against the record as it now stands. A record corrected in between is not kept, and neither is one whose earlier download is unreadable.
- Without a keep, the document re-derives as a changed one would. Raw retrievals are never deleted, so an unreadable download needs corruption.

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

### Hunt on the summary rule

A read-only Codex pass reviewed the first version of the summary rule, which blanked every `id` and the three header times outright. Each finding and its outcome:

1. **Blocker: blanking every `id` hides clinical identifiers and reference targets** (device ids in `participantRole/id@extension`, entry ids that entry references point at). *Accepted:* only document and top-level section roots, with the shape, no-extension and unreferenced checks. Tested for an entry id, a device id and a referenced section id.
2. **Blocker: blanking documented times hides clinical corrections.** `serviceEvent` high is a procedure's end, and author and signature times can reach note facts. *Accepted:* the period end is compared, and author and signature times are blanked only when equal to the copy's own generation time. Tested.
3. **Major: a replay with an unreadable earlier manifest loses the summary's identity.** *Partly accepted.* Codex suggested holding, but there is no hold to reach for: without a kept entry the job binds to the later revision, and core publishes there (a test showed it). Byte-proven documents now use their own hash, and an unreadable earlier manifest does not affect them. Tested. A summary re-derives as a changed document would, since raw retrievals are never deleted.
4. **Major: a pre-PR worker resuming between import and enqueue.** *Documented* in the PR's deployment concerns. That worker's job binds to the later revision: a fact matching the kept record's counts as existing, and any other is added beside them. Only a crash between import and enqueue during a rollback reaches this.
5. **Major: the tokenizer accepted foreign and malformed XML.** *Accepted:* the strict shape above. Tested for each case Codex reproduced.
6. **Major: `String.replace` replacement patterns let `$` and `$$` collide.** *Accepted:* blanking by position. Tested.
7. **Major: an ignored value containing `>` or `\pict` changed the stripped text or the media check.** *Accepted:* blanked values are digits, dots, hex or dashes.
8. **Minor: `application/xml; charset=UTF-8` missed the rule.** *Accepted.* Tested.
9. **Minor: quadratic path building, and repeated reads.** *Accepted:* paths are built to depth 6, and digests are cached per import.
10. **Minor: two tests could pass for the wrong reason.** *Accepted:* the date case keeps its value, a member-deleted fact under a restamped copy catches a wrong fact identity, and the worker's unit is checked. With fact identity on the raw hash, the deleted-fact test fails.

### Re-check of the summary rule and the wake fix

A second read-only Codex pass reviewed those responses and the internal-wake fix. Each finding and its outcome:

1. **Blocker: the rule also applied to stored notes.** A stored C-CDA corrected with its document, author and signature dates together kept the old extraction. *Accepted:* only downloads from the generated-summary query take the rule, on both sides. Tested: a stamped note from another query re-derives, and it fails without the gate.
2. **Major: member work in the wait's guard could be cleared or go stale.** An empty mailbox probe cleared it while a delivery was still queued, and an answered message kept it set for later clinical-only rounds. *Accepted:* passes without an assistant phase carry it, a checkpoint keeps only work still owed, and a due durable effect also ends the wait.
3. **Major: a retryably blocked member message was invisible to the guard.** *Accepted:* it counts as work still owed.
4. **Major: a wake that came while the runtime was clean got only one check.** *Accepted:* the wait checks again on each wake and on background progress. Tested at the controller, and it fails with a one-shot check. Background progress still never counts as member input.
5. **Major: the reference check compared literal spellings.** *Accepted:* it decodes numeric character references and ignores case. Tested for both.
6. **Major: a replay took its hash from the record as it now stands, without proving equality.** A correction imported in between would have lent its hash. *Accepted:* replay runs the import's proof against the current record. This replaces the byte-proven replay shortcut from hunt finding 3: a replay whose earlier download is unreadable now re-derives. Tested for both.
7. **Minor: an empty attribute equalled a removed stamp.** *Accepted:* a removed stamp hashes as `<`. Tested.
8. **Minor: a `>` in an attribute could change the extractor's text under equal digests.** *Accepted:* such a document compares by bytes. Tested. The 11 real matches are unaffected.
9. **Minor: the reference check scans the document once per id.** *Accepted:* more than 32 ids compare by bytes. The member's summaries have at most 13 sections.
10. **Minor: two tests overstated what they proved.** *Accepted.* The date case now supplies the corrected date and checks the rebuilt fact's day. The long-round foreground test was dropped, as above.

## Failure modes considered

- **Bytes changed but the resource did not** (the Binary changed behind the same URL): the record supersedes and the facts re-derive. Tested for HTML, and for a regenerated summary with changed narrative, a changed entry value or a changed entry date.
- **A regenerated summary with only its stamps changed:** kept, with nothing planned and no apply, across a third copy too. When the first extraction never finished, the kept job extracts the current file once under the first copy's hash, and both jobs then find it. A fact the member deleted stays deleted. Tested.
- **A stamp that is not a stamp:** an id referenced elsewhere, an author time unlike the copy's own, a moved period end. These are compared, so the summary re-derives. Tested.
- **A stored note edited only in its dates:** it came from another query, so it compares by bytes and re-derives. Tested.
- **A correction imported between a later read and its replay:** the replay's proof fails against the corrected record, so nothing is kept. Tested.
- **The active record's evidence manifest is missing or fails attestation:** the proof throws, so the record supersedes.
- **Previously unavailable, now downloaded:** there is no earlier download to compare, so the record supersedes. Tested.
- **Earlier extraction never finished, or its facts are gone:** the dry run finds them missing and the page applies, bound to the kept revision. Tested for documents and structured sources.
- **Held or overlap-only pages:** these finish without an apply, with the same counts and hold reasons the apply records. No consumer reads an empty enrichment receipt. Tested for a held structured reread and an overlapping second parent.
- **Mixed deploys:**
  - New readers accept old jobs. `keptAttachments` and its `sha256` arrive together in this PR, so no deployed reader knows one without the other.
  - Old readers fail closed on a job that carries `keptAttachments`, without changing it.
  - Raw evidence and canonical shapes are unchanged.

## Expected effect

Measured by replaying the member's stored 11-25 retrieval as a later read on a local copy of their vault. See the PR for the counts.
- The 105 documents with byte-identical files are kept, along with their facts.
- 11 of the 13 regenerated XML summaries are kept too, with no extraction and no new facts. The other two re-derive.
- A second later read of the same content keeps everything: no extraction, no apply and no new facts.
- Structured sources and kept documents whose facts are live finish without an apply.

## Verification

`packages/vault-usecases/test/clinical-document-reread.test.ts`, through the real `importClinicalFhirSnapshot`:
- **Same bytes:** kept with its revision, nothing planned, and the job finishes without an apply. Facts are unchanged.
- **Kept, extraction finished only after the reread (worker path):** the page applies and binds to the kept revision.
- **Changed text, and a regenerated summary with changed narrative, entry value or entry date:** superseded and rebuilt with the new value, and on the new day for the date case.
- **A stamped note from another query:** superseded and rebuilt.
- **Regenerated summary, stamps only:** kept for a second and a third copy, keyed by the first copy's hash, with nothing planned and no apply.
  - If the first extraction never finished, the current file is extracted once and both jobs reuse it.
  - A fact the member deleted stays deleted.
  - A replayed import keeps the first copy's hash.
- **Replay:** keeps nothing once a correction is the record's revision, or when the kept record's download can no longer be read.

`packages/vault-usecases/test/clinical-document-content.test.ts` covers the digest:
- **Equal** across stamps, including with a `charset=UTF-8` media type.
- **Different** for an entry value, entry date, narrative, entry id, device id, the period's end, an author time that is not the copy's own or is empty, a retained attribute containing `$` or `$$`, and an added entry. Also different for a document id that is referenced elsewhere (in any spelling or case), has an extension or is not an OID or UUID.
- **No digest** for:
  - another media type or charset
  - another root, or no HL7 namespace
  - a namespace change below the root
  - unbalanced or mismatched qualified tags
  - a stray `<`, or `<` or `>` in an attribute
  - more ids than it checks
  - a DOCTYPE
  - a duplicate attribute
  - two roots
  - invalid UTF-8

On the 13 real pairs, 11 digests are equal and none is null.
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
- the restamp comparison, and keying by the earlier hash (both summary tests failed)
- the replay's earlier hash (the replay summary test failed)
- fact identity under the earlier hash (the member-deleted summary test failed)
- the unreferenced-id check, and the author time equal to the copy's own
- reference decoding, case folding, the removed-stamp marker, the id cap and the `>` rule (one digest test each)
- the generated-summary gate (the stored-note test failed)
- the replay proof (both new replay tests and the replay summary test failed)
- internal wakes (the wake test failed), and the repeated check (the controller test failed)

Updated tests:
- `clinical-enrichment.test.ts` and `clinical-structured-enrichment-flow.test.ts` now expect identical rereads to finish without an apply.
- The overlap test (same bytes under a second parent) and the structured hold tests now expect a page that writes no fact to finish at the cursor, with the same counts.

Suites:
- vault-usecases: the clinical suites pass. The one other failure, `experiment-progress-metric-projection`, also fails on origin/main.
- importers: all tests pass.
- assistant-runtime: the clinical, checkpoint, workspace-runner, system-recording, system-mailbox, entrypoint and wake suites pass.

## Part 4: fast unchanged-source checks, and text windows cached by their text

### What the first live sync showed

A sync of the member's connection on 2026-11-30, after Parts 1 to 3 shipped (counts only):

| | Previous sync | First sync after the fix |
|---|---|---|
| Records superseded | 118 | 2 |
| Facts retracted | 1,121 | 60 |
| Extraction calls | 39 | 13 |

Two problems remained:
- **Extraction started 43 minutes after retrieval.** Every job checks each kept document page and structured source against canonical facts: about 150 pages and 480 sources per sync, at roughly 0.46 s each. A check writes nothing, so it does not count as enrichment work. The idle checkpoint therefore ended each invocation about a minute in, and the next wake came 7 to 13 minutes later. The planner crossed the same sources before it reached the two changed summaries.
- **13 calls for two summaries.** The two summaries the provider changes at every read are long: one is read in 3 windows and the other in 10. A compared field changes in each, so they re-derive, and every window was read again. Their extracted text did not change: the member's 11-25 and 11-29 copies of all 13 summaries, these two included, have identical extracted text.

### Where the time went

Measured on a local copy of the member's vault, with an 11-29 job reset to its start:
- A cached document page: 20 ms.
- A structured source: 560 ms. All of that is attestation. Its parent lookup, `findEventsByExternalRefs`, makes two full passes over the event ledger. Each pass decompresses every archived month and parses every row: 57 shards, 28 MB.

### Changes

- **External-ref lookups read only what changed.**
  - Core keeps one small index per ledger shard: its event ids, and the version and facet of each revision under each external identity.
  - Each index is keyed by the shard file's device, inode, size, and modification and change times. Only a regular file's index is kept, and the indexes hold at most 250,000 entries in all.
  - A lookup takes its candidates from the indexes, chosen exactly as the full scan chose them: events with a revision matching the request. A matching row with no event id is validated, and throws, as before.
  - It then lists and stamps the shards again and reads only those holding a candidate, so a shard written in between is read. An archive is parsed only for candidate rows.
  - On the vault copy, attestation fell from 560 ms to 34 ms per source, and a 100-source job from 57 s to 3.2 s, with the same counts.
- **Text windows are cached by their text.**
  - A text document read in more than one window gives the model only the window's text, with no shell, so the model cannot read the file. Equal window text is therefore an equal extraction.
  - Such a window has two keys: its download's bytes, as before, then a key it shares with other copies. The shared key hashes the window's text, and whether it is the last window of a file with embedded media, since that window carries the media warning.
  - The lookup reads the bytes key first, so a page's own reading always wins. For a kept summary, that key is still the earlier copy's hash.
  - A window found under the shared key is saved under this copy's bytes too, and takes this copy's page count. The shared key keeps the first reading saved under it.
  - Single-window text documents, PDFs and images can let the model read the file, so they stay keyed by bytes. So does text over the 600,000-byte limit, which the extractor holds.
  - One shared function cuts the windows for both the extractor and the cache, and one shared check finds embedded media. The window text comes from the integrity-checked bytes the stored-document read returned.

### Rejected: skipping kept sources

Leaving kept documents and structured sources out of later jobs would remove the walk entirely, but it drops two guarantees from Part 3:
- A kept page whose fact matched another source's fact writes nothing. If that other source later drops the fact, for example a summary that lists only recent results, only a re-check of the kept page brings it back.
- A page held after three provider failures has no other retry.

Because the check itself is now cheap, it stays.

### Rejected: content-aligned windows

Content-defined boundaries would stop an insertion from shifting every later window. They were measured on the 12 summaries whose text changed between the member's 09-17 and 11-25 copies:
- Fixed windows reuse 9 of 36 windows, so 27 calls.
- The best content-aligned setting of a similar size needs 25 calls. A second setting needs 28.
- Smaller aligned windows reuse more windows but need more calls: 28 and 51. Each call also carries a fixed prompt of about 7k tokens.

The real edits were spread through each summary. Saving 2 calls over a two-month gap does not justify moving every window boundary, and that move would also orphan every cached window.

### Not changed

- A cursor step still does not count as enrichment work for the idle checkpoint, and a successor wake can come minutes later. With each step now about 30 ms, a sync's walk takes about 20 s and fits in one invocation.
- Windows read before this deploy are cached under their download's bytes. A provider's next copy has new bytes, so the first sync after the deploy reads such a summary's windows once more, under their text. After that, its unchanged windows are free. Avoiding that one read would mean handing the superseded download to the job and comparing its windows. A single read does not justify that code.

### Review of Part 4

A Codex bug hunt on the diff returned nine findings:

| Finding | Outcome |
|---|---|
| The shared key was read before the bytes key, so another copy's reading could replace a page's own | Accepted. The bytes key is read first, and a shared reading is saved under the copy's bytes. A new copy with no reading of its own is read afresh at HEAD, so reusing a reading of the same text is no worse. |
| A reused last window could lose the embedded-media warning | Accepted. The media warning is part of the shared key. |
| A cache hit skipped the 600,000-byte text limit | Accepted. Over-limit text has only its bytes key. |
| The second phase used indexes from the first, so a shard written in between could be skipped | Accepted. The second phase lists and stamps the shards again. Across both phases this matches HEAD, whose two full passes were also unlocked. |
| A row with no event id became a miss, and a malformed row of another facet could throw | Accepted. Candidates match version and facet as the full scan did, and an id-less matching row is validated. A test pins both cases, and it passes against HEAD too. |
| The shared key omits the vault's timezone | Rejected. The cache is per vault, and the bytes key omits the timezone too. A timezone change affects both keys the same way. |
| Only the shared key was written, so a rollback would read every window again | Accepted. Every save writes the bytes key too. |
| The index had no memory bound | Accepted. It holds at most 250,000 entries. |
| A warm cache skipped the on-disk path guard | Rejected. Attestation reads the stored document through `resolveVaultPathOnDisk` and checks its hash before any cache read. The window text now comes from those same bytes, not a second read of the path. |

### Verification (Part 4)

`packages/core/test/event-external-ref-lookup.test.ts`:
- An event first written after an earlier lookup is found.
- A malformed matching row fails only the lookups it matches.
- A batch matches identity, version and facet against the latest revision only.
- A month archived after a lookup read it plain is still found.
- A repeated lookup reads one shard, and a lookup with no candidate reads none.

`clinical-document-reread.test.ts`:
- A long summary whose copy changed only an entry value re-reads no window, its facts re-derive from the cache, and the copy keeps the windows under its own bytes.
- A same-length edit re-reads only its window.
- Windows cached only under the download's bytes are still found.
- A copy's own reading wins over another copy's reading of the same text.
- A copy that adds embedded media re-reads only its last window.
- Text over the limit shares no window.

The new core tests pass against HEAD except the read-count test. Each change was disabled in turn, and its tests failed:
- an index that never re-reads a changed shard: 1 test
- the original full scans: the read-count test
- text keys: 3 tests
- the shared key read before the bytes key: 3 tests
- no media state in the shared key: 1 test
- no text limit on the shared key: 1 test
- no copy of a shared reading under the copy's bytes: 1 test
- saves under the shared key only: 1 test

Suites: core (71 files, 1,186 tests), clinical-records (96), the vault-usecases clinical suites (199) and the assistant-runtime clinical suites (175) all pass. The complexity guard passes.

## Part 5: planning passes cached sources before attesting them

### What the second live sync showed

A test sync on 2026-11-30, after Part 4 shipped (counts only):

| | First sync after Part 3 | After Part 4 |
|---|---|---|
| Retrieval end to first extraction | 42.7 min | 13.6 min |
| Extraction calls | 13 | 4 |

The calls are now what changed. The wait is not.

### Where the time went

- The live runner attests about 14 times slower than the vault copy. One 100-source job took 54 s live against 4.0 s locally, with the same counts.
- Each planning round attests every unit ahead of every cursor before it checks the cache.
  - On the vault copy a round takes 7.5 s.
  - Most of that is the canonical source-note lookup. It decompresses an archived month for each source, and each source also parses its page again.
  - Live, that is about 2 minutes a round.
  - A checkpoint or a pause throws the round away.
- So the one changed document was reached only after the cursors had walked the earlier jobs.

### Change

The planner checks the cache from what a source's manifest-bound bytes fix, before it attests anything.

- **A structured source.**
  - Its page is read, hashed and parsed once per job in a planning pass.
  - The resource hash, patient binding, revision and clinical date are checked and computed as attestation does.
  - Then its cache entry is checked.
  - A cached source needs no unit whatever its parent's state, so the canonical lookup is skipped.
- **An attachment ahead of the cursor.**
  - Its parent record gives the clinical date. Each parent page is parsed once per pass. An ineligible parent plans nothing, as before, so the check stops there.
  - The runner's per-invocation page count gives the pages, and each page's bytes key is checked.
  - A count names the SHA-256 of the stored bytes and refuses other bytes. That is the storage receipt's digest when the download's images were omitted. The runner's count memo is keyed by it too, and keeps a failed count only for the rest of its planning pass.
  - When every page is cached, the download is not read, hashed or text-extracted. That read takes the canonical write lock.
  - Any missing page falls back to attesting the attachment, which also finds windows under a shared text key.
  - The cursor's own attachment is always attested, since its page count and first page come from the job.

Attestation itself splits into the file part and the canonical lookup, so the planner, the cursor and saves keep one implementation of each check.

### Expected effect

- On the vault copy, a planning round fell from 7.5 s to 0.37 s, finding the same 3 pages.
  - With 80 of the 527 cache entries removed, both versions plan the same 81 units. Their JSON is byte-identical.
  - That round fell from 7.2 s to 1.7 s, since every uncached unit is still attested.
- Live, a round should take seconds, so extraction should start within the first wake after retrieval.

### Not changed

- **The cursor walk.**
  - It still attests each source and checks each cached page against canonical facts, which Part 3 needs.
  - That is about 37 ms a step on the vault copy and about 0.5 s live, so a sync's walk takes several minutes live, not the 20 s Part 4 estimated.
  - Profiled on the vault copy:
    - Decompressing archived months is about 10% of the walk.
    - Parsing the plain current month in full is about 8%.
  - Caching decompressed months would trade container memory for that 10%.
  - Searching the plain month by id would let a malformed current-month row go unseen.
  - Neither is done here.
- **The controller.**
  - It still discards a round on a pause.
  - It still stops continuing after two checkpoints without progress.
  - With a round of seconds, neither should hold off the first extraction.

### Review of Part 5

A Codex bug hunt confirmed that the cache identity matches HEAD:
- clinical date, media type and kept-attachment hash;
- shared text keys, the prepared cursor and the saved page count.

It also confirmed that the cursor and saves still attest fully. It returned three findings:

| Finding | Outcome |
|---|---|
| The planner counted pages from bytes it had not checked. The runner keeps a count for the whole invocation, so a wrong file at that path could hide uncached pages even after the file was fixed. | Accepted. A count names the download's SHA-256 and refuses other bytes, and the runner's memo is keyed by it. This also closes the old path's gap between attestation and the count. |
| An attachment whose parent is ineligible had its pages counted, for example by `pdfinfo` | Accepted. The check returns as soon as it sees an ineligible parent, which plans nothing, as before. |
| A failed page read was kept for the rest of the pass, so one transient error suppressed the page's other sources | Accepted. A failed read is dropped, so the page's next source reads it again. |

### Re-check of Part 5

A second Codex hunt on the committed fixes confirmed:
- the ineligible-parent stop;
- the per-pass page reads, which drop a failed read without an unhandled rejection;
- structured selection, cache keys, patient binding and save-time attestation.

It returned two findings:

| Finding | Outcome |
|---|---|
| The count named the download's digest. A download whose images were omitted keeps other bytes under a storage receipt, so a valid long HTML document lost every window after its first. | Accepted. The attested path counts by the digest attestation checked. The check ahead of the cursor reads the receipt for the retained digest, through the same function the stored-document read uses. |
| The runner kept a failed count for the whole invocation, so a repaired file stayed unplanned | Accepted. A failed count is dropped, so the next attempt counts again. |

A third hunt confirmed all five fixes. It found no unit-selection difference across 128 synthetic structured-source cases and eight attachment-cache configurations. It returned one finding:

| Finding | Outcome |
|---|---|
| Dropping every failed count made an unreadable PDF be counted again at each reference in a pass, and once more by each fallback. One case made 14 `pdfinfo` calls where HEAD made 1. Each call can take its 15-second timeout before ready units are dispatched. | Accepted. A failed count is kept for the rest of its planning pass, so the next pass still counts again. |

### Verification (Part 5)

- `clinical-document-reread.test.ts`:
  - A kept structured source with a cached reading plans nothing and makes no source-note lookup.
  - A changed source is attested and planned.
- `clinical-enrichment.test.ts`:
  - A cached attachment ahead of the cursor is passed without its download being read.
  - One missing page gets it attested and planned.
  - Both page counts name the manifest's hash.
  - For a download whose images were omitted, every window is planned at and ahead of the cursor, and the cached attachment ahead is passed by its receipt's digest.
  - An ineligible attachment ahead is not counted.
  - An uncountable attachment still leaves the cursor's page planned.
- `clinical-page-reads.test.ts`: a page is read once per pass, and read again after a failed read.
- `clinical-enrichment-document.test.ts`: bytes with another hash are refused, before any PDF tool runs.
- `hosted-runtime-clinical-enrichment.test.ts`: a failed count is reused within its pass and retried in the next, and a successful one is kept.
- Each change was disabled in turn, and a test failed every time:
  - no structured check;
  - no document check;
  - missing pages ignored;
  - cache existence ignored;
  - wrong clinical date;
  - the check run on the cursor's attachment;
  - no fallback on a failed check;
  - a count without the hash;
  - ineligible parents counted;
  - failed reads kept;
  - no memo;
  - no hash check in the count;
  - either count naming the download's digest;
  - the runner keeping failed counts;
  - the runner keeping no counts;
  - no failed-count memo within a pass;
  - one counter shared by every pass.
- Full plans of the vault copy, with 80 cache entries removed, are byte-identical before and after.
- Suites:
  - The vault-usecases clinical suites (205 tests) and the assistant-runtime clinical suites (177) pass.
  - The test typecheck passes for both packages.
  - The complexity guard and the docs drift check pass.

## Part 6: summaries signed a second late, and notes rendered again (Dec 9)

After Part 2 shipped, daily syncs still superseded a few documents on two Epic connections of another organization, and withdrew every fact derived from them. Each fact was then extracted again. The member's vault was read locally, with consent, and compared by element paths and counts only. The causes:
- **Summaries signed a second late.** In some copies, `author/time` and `legalAuthenticator/time` were one second after `effectiveTime`, when the generator crossed a second while writing. Every other difference was a stamp Part 2 already blanks. These times are now blanked when they are whole seconds in the generation time's own offset (or both have none), up to a minute after it. A clinical correction that moves an author time would have to land within a minute after a fresh generation time, so this keeps the review finding that blanking documented times hides corrections.
- **Notes rendered again.** Epic renders a clinical note again on each download. The HTML gave each citation `span` a new `id`, and the RTF gave each citation bookmark a new name, always `epiccitedata` or `epiccitedisp` followed by a UUID; the text and everything else were identical. For the notes query's HTML and RTF only, `clinicalDocumentContentDigest` hashes the text between such anchors. An anchor is skipped only as an HTML `id` value found once in the note, or as an RTF name found exactly twice, each after `\bkmkstart` or `\bkmkend` and before `}`. An anchor referenced anywhere else, in any spelling, is compared. The note's XML still compares by bytes, so the review finding about a corrected stored C-CDA note stands. `isRerenderedClinicalDocument(query, mediaType)` is the single gate for the import's keep proof, the repeat check and raw retirement.
- **A retired copy the keep proof needed.** The proof reads the download the live record's cited page lists, whenever the fresh copy's bytes differ. Raw retirement pinned only the page, so a summary copy held by a later copy with the same digest could go, and the next sync then superseded the record because its earlier download was unreadable. Retirement now keeps every document that a live record's cited page lists for that record, as `event_ref`. That is one copy per document; the later repeats still retire. The pass marker schema moves to `v4`, so every vault runs once under the new rules.

**Still open.** Epic sets a smoking-status observation's `effectivePeriod.end` to the download date, and the source note renders the resource, so that record supersedes daily, with its two structured facts. Fixing it means treating the end as a stamp in the importer's note, the keep proof, the repeat check and retirement. It is left for a separate change.

**Verification:**
- On the vault copy, every changed summary and note in the newest pair of downloads compares unchanged, except one summary whose content really changed. No live record cites a retired download that its fresh copy differs from.
- A unit test of each rule, an end-to-end reread for a late-signed summary and an anchored note, and a retirement test that syncs again after retiring. Each fails with its rule removed; without the pin, the next sync supersedes two summaries and the note.


## Part 7: retire the copies the churn left behind (Dec 9)

With Part 6 live, the daily churn stops, but each churn day left its copy of every churned summary and note on disk. On the member's vault copy, most of these could not retire, for three reasons:
- **History pins.** The pass pinned every raw path any ledger line names. Each churn day withdrew facts read from one copy and made them again from the next, so every day's copy stayed named by a withdrawn fact's earlier revision. Core validation checked every revision's references, so retiring one would have reported it missing.
- **Retired batches.** A batch an earlier pass retired from (most of them, from the byte-only pass) was never a target again, because raw is write-once and its `retired.json` could not change.
- **No kept holder.** When every copy of a document sat in earlier batches, none was a kept holder, so all of them stayed.

The changes:
- **Pins** (`clinical-duplicate-cleanup.ts`): only each record's current revision pins what it names, and a withdrawn fact (a deleted record with a facet) pins nothing. A deleted source record still pins its page, since the import's keep proof and historical parser holds read it. A record whose id or lifecycle cannot be read pins everything its lines name.
- **Validation** (`core/src/vault.ts`, `clinical-raw-validation.ts`): an event revision may name a clinical raw file that is absent when its batch's retirement record, bound to the batch manifest, lists it. The same rule already held for the manifest's own listing.
- **Retired batches:** a later pass may retire more from one. The commit replaces the record through Core's guarded raw replacement (`rawReplacement`, the path clinical image minimization uses), with one listing every retired file. Classification reads the record's bytes, and the commit is refused if they changed. A record that does not match its manifest leaves the batch a holder only.
- **Newest copy holds the rest:** when no kept file holds an attachment, its newest verified copy stays and the older copies with the same bytes or content digest retire. Pages still need a kept holder.
- The pass marker moves to `v5`.

Every reader of deleted records was checked. Historical parser holds open a deleted source record's page, so those stay pinned; review round 1 found this after a first version unpinned every deleted record. No other reader opens a withdrawn fact's or an earlier revision's raw files. The enrichment fact lookup reads only their lifecycle; the hosted media walkers read only capture, meal and inbox paths; and the workout, document and activity raw-ref lookups do not touch clinical paths.

**Verification:**
- On a copy of the member's vault, the new rules retire most of the remaining duplicate summary and note copies; almost all of their batches already had a record, which the commit replaced. Validation reports no issues before or after. Entities, metrics, presentation aliases and the export are identical to the untouched copy, and a second pass finds nothing more.
- Tests:
  - a copy named only by an earlier revision, or by a withdrawn fact, retires, and the vault still validates and reads the same;
  - a copy a current revision or a deleted source record names stays;
  - a historical parser hold's page stays through two later refreshes and a pass, and the next refresh still imports;
  - a batch retired from earlier retires more, with a record listing both;
  - a record changed after classification, or created by another writer, refuses the commit;
  - a record bound to another manifest leaves its batch a holder only;
  - the newer of two candidate copies stays and holds the older;
  - Core accepts a retired copy only when a bound record lists it.
- Each rule fails its test when removed: all revisions pinned, all deleted records pinned or all skipped, the Core rule off, retired batches skipped, no union, retired files not excluded, no manifest binding, and either record guard off.

## Part 8: keep only the newest version of each summary (Dec 9)

With Part 7 applied, the member's vault copy still held an older version of almost every summary. One visit changed the chart, and Epic rendered every summary again with the new dates, values and encounters. Each older version differs from the newer one in content, so no kept copy held it. No current record cites these versions, yet they would stay forever, and every later chart change would add another full set.

The owner decided that the cleanup keeps only the newest version of each Epic summary (`document-references-summaries`, XML).
- **Rule** (`clinical-duplicate-cleanup.ts`): a kept version of the same document (type, id, attachment index and media type) holds every earlier version, if its content can be read and its batch is newer. Notes are unchanged: a note changes only when amended.
- **Still kept:**
  - a version a reader names (current record, live page, receipt, repeat locator, active enrichment);
  - a version newer than every kept one;
  - a file two documents share, which is compared by its bytes.
- The pass marker moves to `v6`.

**Verification:**
- On the vault copy, every summary is down to one version, apart from copies current records cite. Validation reports no issues, and entities, metrics, presentation aliases and the export are identical. A second pass finds nothing more.
- Tests:
  - earlier versions go once a newer one is kept;
  - a version a record compares with stays;
  - a newest version whose content cannot be read holds nothing;
  - a note's earlier version stays;
  - an older kept version never holds a newer one;
  - a newer version of one document never holds a file another document shares;
  - the next sync still proves the unchanged documents unchanged.
- Each rule fails a test when removed: the rule off, an unreadable version holding, notes included, the time order dropped, and the shared-file guard dropped.

## Part 9: retire live-cited duplicate documents via `retired.json` digests, unpin dead bounded-window locators, and normalize Epic RTF version headers (Dec 10)

With Part 8 applied, clinical raw still kept three duplicate buckets:
- **Live-cited older document copies.** Every document kept both its latest copy (in the latest retrieval / repeat locator) and its older copy (named by live facts or its record's cited page so `sameClinicalDocument` could read it on future syncs).
- **Dead dated `bounded-window` repeat locators.** Pre-Part-6 Epic daily windows (and Oracle daily windows) wrote per-day `repeat-evidence/*.json` files keyed by `daily-YYYY-MM-DD` whose exact millisecond `[from, to]` bounds can never match another run, pinning those batches indefinitely.
- **Epic RTF header version stamps.** Across Epic releases, RTF clinical notes changed only the leading version control word (`{\rtf1\epicV<digits>\`), causing identical notes to keep multiple copies.

The changes:
- **Bound retirement digests** (`clinical-records`, `core`, `clinical-source-resources.ts`, `clinical-duplicate-cleanup.ts`): `retired.json` (`murph.clinical-raw-retirement.v1`) adds optional `contentDigests` mapping retired downloaded attachment paths to their content digests, validated by schema and Core `validateVault`. `readAttestedClinicalManifest` returns `manifestSha256`. When `sameClinicalDocument` compares a restamped fresh download against a retired earlier copy (`ENOENT`), it reads the batch's bound `retired.json` and verifies `manifestSha256`, `files`, and unambiguous media type; corrupt bytes on disk, unbound records, or missing digests still fail closed.
- **Same-content event-pinned attachment retirement** (`clinical-duplicate-cleanup.ts`): an attachment named only by live records or facts retires once a kept copy holds the exact same bytes or content digest (never under `heldByNewerSummary` different-content supersession), recording its content digest when rendered. Re-retirement merges and preserves earlier `contentDigests`. Subsequent passes also read already-retired attachments still cited by live records and preserve at least one matching surviving copy against different-content `heldByNewerSummary` until the canonical record advances or is withdrawn (ReviewGPT round 1 finding). The locked recheck still drops any different-content candidate if a live record starts citing it.
- **Bounded-window repeat locators** (`clinical-repeat-evidence.ts`, `clinical-duplicate-cleanup.ts`): `rememberClinicalPage` and `retainedClinicalPage` skip `bounded-window` slices, and `collectRepeatEvidencePins` does not pin attested v3 `bounded-window` batches (failing closed on unreadable, v2, or non-windowed manifests).
- **Epic RTF header version stamp** (`clinical-document-content.ts`): `noteDigest` ignores the leading `{\rtf1\epicV<digits>(?=\\)` control word when present, without colliding with unstamped RTF or matching anywhere else.
- The pass marker moves to `v7`.

**Verification:**
- Local replay on a copy of the member's vault retires all remaining duplicate attachments and dead bounded-window batches; validation reports 0 issues, entities/metrics/aliases/export are identical, a second pass finds 0, and a side-by-side next-day repeat + restamped import replay produces 0 mismatches against the untouched copy.
- Unit and integration tests cover schema/Core validation, RTF `\epicV` stamps and negative cases, retired `contentDigests` keep-proof/replay/repeat-check and fail-closed faults, bounded-window locator skipping, re-retirement digest preservation, locked recheck race protection, and Epic fidelity.

## Part 10: prune dead clinical runtime artifacts (bounded-window locators, retired enrichment jobs, unreachable `extraction-v4` caches) (Dec 10)

With Part 9 applied, clinical raw attachments were down to one copy per document, but `.runtime/operations/clinical-records/` still accumulated three dead runtime buckets across historical syncs:
- **Legacy `bounded-window` repeat-evidence locators:** Part 9 stopped pinning them and stopped writing new ones, leaving orphaned `repeat-evidence/*.json` files pointing to already-retired dated batches.
- **Retired-batch terminal enrichment job files (`enrichment/<jobId>.json`):** once a batch is retired and no longer referenced by `pending.json` or surviving `repeat-evidence`, its terminal (`complete`/`blocked`) job file is never read again.
- **Unreachable `extraction-v4/<hash>/*.json` cache directories:** daily restamped document downloads and superseded attachments left behind per-download cached extraction copies (and duplicate window copies) that `pruneSupersededClinicalExtractionCaches` (`extraction-v1/v2/v3` only) never pruned.

The changes:
- **Shared bounded-window and extraction cache helpers** (`clinical-repeat-evidence.ts`, `clinical-enrichment.ts`): export `isBoundedWindowRepeatBatch`, `CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY`, `clinicalExtractionCacheDirectoryKey`, `clinicalDocumentTextWindowCacheShas` (sharing a single window-digest helper with `documentCacheIdentity`), and owner-exact enrichment job/index parsers.
- **Quiescent runtime pruner** (`clinical-runtime-prune.ts`, re-exported from `clinical-duplicate-cleanup.ts`): `pruneClinicalDuplicateCleanupRuntime` runs under `withClinicalDuplicateCleanupLocks` with vault-root symlink verification (`resolveVaultPathOnDisk`), pass deadlines, and per-batch bounded page caches:
  1. Prunes attested v3 `bounded-window`-only entries from `repeat-evidence/*.json` (deleting empty locator files or trimming trailing `null`s while keeping surviving page indexes aligned; fails closed on symlinks or unreadable files).
  2. When enrichment is quiescent (empty `pending.json` and all jobs `complete` or `blocked`), deletes terminal `<jobId>.json` files not pinned by surviving `repeat-evidence` or pending hosted enrichment mailbox retries whose root batch has a Core-valid manifest-bound `retired.json`.
  3. Deletes unreachable `extraction-v4/<sha256>/` directories while preserving every cache key needed by surviving jobs (attachments, all `keptAttachments` hashes, `structuredSources`), all live on-disk attachments (including Apple Health connections, minimized `storedSha256` receipts, and verified multi-page text-window hashes), and retired attachments still cited by live canonical events (including cross-date text-window derivation from verified holders and malformed-row document pins); fails closed on active enrichment, symlinks, damaged raw/storage bytes, non-empty manifestless batch directories, or unreadable manifests, jobs, repeat locators, mailbox state, or event shards.
- **Hosted standing pass** (`hosted-runtime/clinical-duplicate-cleanup.ts`): bumps the pass marker to `v8`, pins outstanding `clinical-records.enrichment-requested` mailbox wake job IDs (failing closed on corrupt mailbox state), runs `pruneClinicalDuplicateCleanupRuntime` with the pass deadline on both zero-raw-retirable and post-raw-commit passes under the same lock, logs aggregate pruned counts/bytes, defers cleanly without backoff when enrichment is active or the deadline expires after progress, backs off without completing on unreadable state, and keeps any post-raw-commit runtime-prune fault non-fatal.

**Verification:**
- Local replays on member vault copies prune all legacy bounded-window locators, retired terminal jobs, and unreachable `extraction-v4` caches with zero second-pass leftovers, identical `validateVault` outcomes, 100% `terminalClinicalEnrichmentCovers` parity across all surviving repeat-evidence jobs, and zero `checkRepeatedClinicalPage` parity mismatches against untouched copies.
- Unit, hosted-runtime (including cold-restore snapshot durability for both raw-retiring and zero-raw passes and mailbox retry pinning), and end-to-end tests cover bounded-window locator cleanup, retired job pruning, active-enrichment deferral, symlink/deadline/integrity hardening, live/Apple/minimized/cross-date text-window/live-event-cited cache preservation, fail-closed corrupt inputs, post-commit non-fatal fault handling, and next-day repeat coverage.

## Part 11: stop daily Epic Smoking History `effectivePeriod.end` churn and harden cleanup pin/marker symlinks (Dec 10)

With Parts 1–10 shipped, only one recurring daily Epic churner remained: open-ended `social-history` Tobacco Smoking Status observations (`LOINC 72166-2`, no `meta.lastUpdated`), where Epic synthesizes `effectivePeriod.end` to the retrieval's local calendar date (`YYYY-MM-DD`) on every daily sync. That caused `observation-social-history` pages to miss repeat elision and supersede the observation + withdraw/re-extract its derived facts daily. In addition, the pre-existing raw-retirement pin scanner and hosted cleanup marker I/O did not validate runtime paths against symlinks.

The changes:
- **Lossless pairwise Epic comparison** (`packages/clinical-records/src/original-fhir.ts`, re-exported from `index.ts`): `indexClinicalResourcesForComparison`, `sameClinicalComparisonResource`, `sameClinicalSearchPage`, `isEligibleEpicSmokingPeriodEndProgression`, and `extractEpicSmokingPeriodEndStamp` preserve exact raw JSON numeric tokens and always accept exact equality first; only for attested `epic-fhir` retrievals at strictly later `fetchedAt`, retrieval-dated (`meta.lastUpdated` absent) `Observation` resources with explicit `observation-category#social-history` and `LOINC 72166-2` accept strictly forward `effectivePeriod.end` progression tracking elapsed time (<= 25 h drift) when `end` is a bare `YYYY-MM-DD` strictly after `start`'s stated calendar date (supporting years `0001`+) and within +/-1 day of `fetchedAt`. `indexOriginalClinicalResources` remains untouched verbatim JSON.
- **Pipeline & Core wiring** (`packages/core/src/mutations.ts`, `clinical-repeat-evidence.ts`, `clinical-records.ts`, `clinical-source-resources.ts`, `clinical-structured-enrichment.ts`, `clinical-enrichment.ts`, `clinical-runtime-prune.ts`, `clinical-duplicate-cleanup.ts`): Core's `rereadsActiveEventImportContent` patches only the verified 10-char `effectivePeriod.end` span (preserving `meta`, whitespace, and section boundaries; never altering `clinicalChangeForAppend` or provider-versioned records); `confirmUnchangedClinicalSources` uses lossless raw tokens, enforces strict exact equality on `same-revision-rendering`, and treats over-nested/unsupported proofs as unproven; `readActiveClinicalSourceRevision` carries the active parent's `canonicalSourceSha256` into enrichment cache/facet identity and runtime-prune pinning so sibling changes never re-extract or resurrect deleted/moved facts.
- **Handle-bound pin/marker safety & mailbox alignment** (`clinical-duplicate-cleanup.ts`, `hosted-runtime/clinical-duplicate-cleanup.ts`): read/write/unlink runtime pin and marker files through `O_NOFOLLOW` handles inside verified vault-contained directories, pin mailbox-held enrichment batches during raw classification and locked recheck, check attempt backoff before reading completion markers, and report exact `attemptMarkerWritten` results.
- **Apple Health runtime-prune fixture** (`clinical-runtime-prune.test.ts`): exercises a real `importAppleHealthClinicalBatch` (`healthkit-anchor`) manifest shape alongside the independent Apple attachment discovery check.

**Verification:**
- Unit, integration, replay, and mutation checks prove daily Epic `Smoking History` repeat-page elision, sibling-change keep-proof without resurrecting member-deleted facts, exact preservation of unchanged historical dates and high-precision numeric tokens, rejection of non-Epic providers, missing category systems, backward `end` moves, same-revision conflicts, member note/section/`meta` edits, real stop dates, and value changes, `O_NOFOLLOW` symlink refusal on pins and markers, mailbox-pinned structured-source preservation, unreadable completion-marker backoff, and zero daily churn across multi-day Epic social-history replays.
Status: completed
Updated: 2026-12-10
Completed: 2026-12-10

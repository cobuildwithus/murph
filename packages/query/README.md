# `@murphai/query`

Workspace-private read-helper, filter, derived-retrieval, and export-pack surface over canonical vault state. Query code must not mutate canonical vault data. It owns the rebuildable local query projection in three write-once files under `.runtime/projections/`, which backs cross-family, aggregate, derived, and lexical-search reads.

Canonical source collection has asynchronous strict and tolerant modes. Export
packs derive health context from the supplied vault read model; they do not
perform a separate filesystem read.

Stale projection readers acquire the existing reentrant canonical write lock,
recheck freshness, and rebuild only when needed. Source capture and publication
stay inside that boundary. Fresh indexed reads take no lock. Do not coalesce rebuilds
with a separate pending promise: a lock owner could join a reader waiting for
that same lock. The `query-wait` timing span measures acquisition;
`query-rebuild` measures actual rebuilding.

SQLite version **43** publishes three independent section files. Their definitions
live in `src/projection/schema.ts`; paths come from
`QUERY_PROJECTION_SECTION_RELATIVE_PATHS` in `@murphai/runtime-state/node`.

| Section file under `.runtime/projections/` | Owned tables |
| --- | --- |
| `query-entities.sqlite` | `query_entities`, `query_search_document`, `query_search_fts` |
| `query-metrics.sqlite` | `query_metric_payloads`, `query_metric_points`, `query_metric_targets` |
| `query-wearables.sqlite` | `query_wearable_summary_shapes`, `query_wearable_summaries` |

Every section stores its schema and ordered source certificate in `query_meta`.
Version 43 records each source's relative path, size and mtime for each section's inputs.

| Section | Certified inputs |
| --- | --- |
| Entities and search | All canonical query sources from `VAULT_QUERY_SOURCE`, including the samples used for daily search summaries. Audit files are excluded. |
| Metrics and targets | Vault metadata, event shards, metric samples and goal documents. Observations, measurements, tests, sample summaries and wearable selections feed points. Goals supply targets. |
| Wearables | Vault metadata, event shards and metric samples. Samples participate in combined-stream selection. The section stores the reporting timezone for sleep patterns alongside the provider rows. |

Strict reads validate the vault format for every section. A journal or food
edit affects only entities, while a goal edit also affects metrics. An edit to
any shared event shard, including a meal or note, changes the file certificate.
Standalone memory and preference documents are outside the canonical query manifest.

Entities also own `metadata_json` and `built_at`. A section file exists only after
publication: the builder replaces any leftover `<file>.tmp`, creates its tables,
inserts rows and writes its certificate and version in one immediate transaction,
then closes and renames the build file over the published file. Builds use
`journal_mode = MEMORY` and 8192-byte pages, without disk sidecars. Readers open
published files read-only; one open handle retains a complete generation even
if the path is replaced between its dictionary and row reads.

Missing, unreadable or other-version files are stale and rebuilt from source.
Publication failure leaves the previous section file untouched. If a later
section fails, earlier renames remain published under their own certificates,
the error propagates, and capture does not run. A retry publishes stale sections.
Atomic rename provides whole-file visibility; missing or damaged state after
power loss is recovered by rebuilding this derived cache.

`getQueryProjectionStatus().fresh` means all three sections are fresh. Status
exists once any supported section is published. `dbPath` identifies the entities
file; counts and build time describe that section and remain zero/null until it
is published.

`publishQueryProjectionSections()` rechecks the requested sections under the
canonical write lock, reads one strict source snapshot, derives stale sections,
then publishes and captures the caller's rows before releasing the lock.
Validation and derivation finish before any section file is replaced. Entity
readers publish only entities; generic metric readers publish only metrics.
Provider-specific metric points read from one certified wearable generation.
Search summarizes display-grade samples directly when metrics are not
being built. A combined publication shares sample summaries and collects the
wearable dataset once for metrics and wearables.

Explicit `rebuildQueryProjection()` forces all three sections, including fresh
ones. Ordinary publication reuses requested sections whose certificates match.
The strict read reuses the locked event and sample file listings.
A fresh read checks only its requested section. A missing file goes straight
to the locked manifest walk. An existing stale file requires a new canonical
observation after waiting, since another writer may have changed the inputs,
rolled back, or published a fresh generation. CLI timing covers the manifest,
status, wait, strict read, derivation and publication as applicable. Separate entity
and metric reads can each read source and publish their own file.

Query SQLite version 30 rebuilds the derived cache with a partial biomarker
index: metric points without a biomarker key remain queryable but occupy no
biomarker-index entries. Replacement files contain only the new generation, so
retired payload bytes are absent from published files. Encrypted snapshots
include exactly the three published section filenames; temporary builds and
legacy shared-store files are excluded. Each snapshot archives all selected
files, including unchanged sections. Canonical source manifests still decide
whether each restored section is fresh.
Malformed plain or archived audit JSONL retains the safe query-source error contract:
logical vault-relative path and line number, without storage parser causes or
source content.
Version 31 creates query databases with 8 KiB pages to reduce overflow-page
waste for JSON-heavy rows. The four standalone entity/search date indexes are
omitted: existing date predicates use `COALESCE`/`substr`, while lexical search
uses FTS rowids. Family/kind, metric, and wearable range indexes remain. Every section build creates this page-size layout. Runtime SQLite stores outside query retain their default page size.
Version 32 stores identical compact metric payloads once per metric publication in
`query_metric_payloads`; metric rows retain their indexed scalars and reference
payloads by integer key. The existing metric query joins the payload table, using
the same codec, filters, order and limits. Metric rows and payloads are built in the same file transaction, so a failed
publication leaves their previous generation intact. An
insertion-local map shares exact serialized payloads without a duplicate text
index; no canonical data or restored SQLite content is omitted.
Version 33 stops projecting untouched legacy Junction oxygen feature measurements
(policy `junction.blood_oxygen_feature_envelope.v1`, device source, `features`
facet, initial event revision). Entity lists, search and generic metric extraction
share this eligibility rule. Historical canonical evidence remains intact; later
revisions remain visible conservatively because they can contain member edits.
Ordinary oxygen readings and v2 temporal features are unchanged. Restored older
query stores rebuild once under this policy; all three query section files remain
part of workspace restore.

Version 35 adds allowlisted typed clinical-fact terms to private search. The
index includes source labels, values, status, coding and qualifiers without
recursing into raw attributes. Safe shared search still excludes structured
payloads. This projection remains rebuildable from canonical notes.

Version 36 clusters metric points in a `WITHOUT ROWID` table keyed by
`(metric_key, effective_date DESC, observed_at DESC, id)`. It removes the unused
metric `sort_rank` and separate metric sort index; the partial biomarker index
remains. An insertion-local ID set preserves global duplicate-ID rejection,
including hash collisions between distinct full identities. Query filters,
ordering, limits and decoded results are unchanged. Unsupported section versions
are replaced from canonical evidence on the next read through their owner.

Run `pnpm exec tsx --expose-gc --tsconfig tsconfig.base.json packages/query/bench/query-projection.ts`
from the repository root with `zstd` installed to measure synthetic rebuild time,
plain bytes, `zstd -9 --long=27` bytes, read correctness and sorted-insertion
packing. The default fixture interleaves four metric keys across 8,000 points.

Version 34 shares ordered JSON field-name dictionaries across wearable summary
rows in `query_wearable_summary_shapes`. Tagged object/array values preserve all
summary facts and internal composition evidence; public summary JSON is unchanged.
Replacement builds rows and dictionaries in the same file transaction. Readers
load both through one read-only handle, including during concurrent publication.
Search documents use an explicit integer primary rowid for external-content FTS
references. Restored section files include their complete rows and dictionaries.

A restored legacy `query.sqlite` is ignored and left alone; current readers build
the new section files. Older runners ignore these section filenames and rebuild
their own legacy cache. The canonical format and query results do not change.

Exact and family-local reads must not rebuild or hydrate that shared projection.
Use core-owned exact readers when the canonical owner exposes one, or use
`resolveCanonicalEntityInFamily()` / `readCanonicalEntityFamilySource()` for a
bounded query-shaped family read. Alias resolution stays inside the selected
family, and exact canonical ids retain precedence over aliases. Collection
reads that still need projection freshness should use filtered APIs such as
`listCanonicalEntities()` rather than materializing the complete vault model.

Event listing uses `listCanonicalEventEntities()` to reuse a fresh entities
section without forcing a rebuild. If missing, stale, unsupported or
wearable-only, it takes the same reentrant canonical write lock, rechecks freshness,
and reads `readCanonicalEntityFamilySource(vaultRoot, "event")` when still needed.
The lock covers strict source capture, lifecycle collapse, visibility and selection;
no cache is published or certified fresh. Kind/date predicates match the existing
indexed operation, including its date fallback. The result is unlimited and in
canonical order so the usecase applies tag/experiment filters before its limit.

A caller that needs only some event kinds passes `{ eventKinds }` to
`readCanonicalEntityFamilySource(vaultRoot, "event", ...)`. Every ledger row is
still parsed and checked, and revisions collapse across all kinds in the same
order, so the result equals the full read filtered by kind; entities are built
only for the surviving rows of those kinds. Event listing passes its kind
filter through when it falls back to the source read.
Event-source errors remain strict; malformed unrelated families no longer block
this event-only read. Explicit global readers retain their existing strict errors
and rebuild policy. No other collection endpoint changes. Manifest/status checks
inspect the entities certificate, and repeated stale event reads reread the ledger.

Experiment listing reads `readCanonicalEntityFamilySource(vaultRoot, "experiment")`
under core's reentrant canonical write lock, including when a global index is
fresh. It preserves strict experiment-source validation, ordering, status-before-
limit and the existing list envelope. Malformed unrelated families no longer
block this list; global readers keep their strict policy. No query cache is read,
published or certified fresh. Repeated lists rescan experiments; a later global
read still performs its own work. Progress, journal and lifecycle APIs are unchanged.

Narrow health collection reads should query that projection by family/kind/date
before decoding records. Exact blood-test and immunization lookups use the
bounded event-family source reader so a stale projection cannot turn one-record
lookup into a whole-vault rebuild.

The first retrieval milestone now lives here too: lexical `searchVault()` over the sparse read model plus `buildTimeline()` for descending journal/event/display-grade sample-summary context.

It also owns Murph's semantic wearable read model: deduplicated daily sleep, activity, recovery, body-state, source-health, compact metric points, and assistant-facing day summaries derived from imported wearable evidence. Dense provider telemetry stays in raw evidence or explicit sample-debug ledgers and is not hydrated by default `readVault()` or `readVaultTolerant()` calls. When `readVault().samples` is non-empty, those rows are display-grade `metric_sample` facts from `ledger/metric-samples/**`, not generic raw `ledger/samples/**` telemetry. Use `readVaultRawTolerant()` only for explicit repair/debug source hydration because it bypasses the default projection filters.

HRV projection preserves measurement ownership. The existing provider resolver
emits at most one selected daily `hrv-rmssd` point across WHOOP Recovery, Oura,
and other provider evidence. Apple HealthKit SDNN uses `hrv-sdnn`. The beta
companion estimate uses `whoop-ble-overnight-prv-rmssd` with no generic `hrv`
or biomarker alias, so it cannot silently alias or aggregate with provider HRV.

Root wearable summary APIs should use the runtime projection helpers such as `summarizeWearableLatestRuntime()` and `summarizeWearableActivityRuntime()`. The lower-level read-model helpers in `src/wearables.ts` are package-internal and expect a full raw/debug read model or an intentionally full source model, not the default `readVault()` projection.

### Device readings and health-store copies

When a watch, ring or known wearable source supplies the same daily metric,
its own reading takes precedence over a merged health-store copy, even if
Apple Health or another store syncs later. Sleep-window selection follows the
same rule after its existing main-sleep eligibility checks. Steps retain their
separate worn-coverage rule. Days without a device reading and source-filtered
reads retain health-store evidence. All candidates remain available for
provenance and raw-observation suppression.

Query schema 37 rebuilds prior wearable selections and MetricPoints through
the existing projection owner; canonical records are unchanged.

### Daily steps

For steps, distance, floors climbed, active energy and basal energy, derived numbers and the observation metric entry list omit
individual Apple Health streams from Junction whenever a combined (`multiple_sources`)
stream exists for the same resource and UTC day. On days without a combined
stream for that resource, individual readings remain eligible. Raw reads still return individual rows by ID.

An experiment baseline anchored to a device row loses its anchor when a combined row arrives for that day.
Appending device rows changes the hosted replica’s data version, as any new ledger bytes do.
Device rows use storage and count toward ledger scan limits.
The importer writes combined and individual rows with the same visibility; a row hand-marked display-visible beside a hidden combined row is not matched in default views.
Matching uses the importer's stored UTC day and the event ledger, so rows written by older importers under a local day key or as legacy samples are not matched.

A worn device's own daily total (source type `watch` or `ring`) is the day's
steps when it is at least half of the merged health-store total. Below half,
or at 0, the device came off or reported nothing and the merged total stands.

A device total last recorded before its own calendar day ended is a partial
count. Once the vault holds a steps total from any source that was recorded at
or after that day's end, the day is finished and the partial count no longer
stands in for the device: the merged total is the day's steps until the device
reports that day again. Only steps totals count as that proof. Other records
can carry a time that stands for a day rather than an instant, such as an
overnight summary stored at noon UTC on its wake date. While no steps total
has been recorded after the day's end, the day may still be today and the rule
is unchanged.

The day's end comes from the record's own time zone, or its UTC offset when it
names none or when that zone's midnight is skipped or repeated on that date. A
record with neither keeps the half rule alone. Collection decides this from
the whole vault, before any provider or date filter, and stores it with the
candidate (`partialCountOfFinishedDay`), so reads from records and from stored
rows agree.

On a day with no merged total, a worn daily total that counts passes over sums
of a source's intraday samples, which cover part of a day. A source-filtered
read keeps that source's own number. One source can hold both kinds of total
(Apple Health with an Apple Watch total and a merged total), and its own read
and board series then follow the same rule. Query schema 40 rebuilds stored
selections with this evidence.

### Ordinary wearable reads

Day, latest, metric latest/trend, drift, activity, body, recovery, sleep,
sleep-pattern, source-health and per-provider metric readers all use the
wearable certificate. On a hit, the reader captures its filtered rows from
the same open SQLite file it checked. This also pins the shape dictionary
and reporting timezone, even if another process replaces the section.

A canonical writer may query its own tentative data before persistence. When
publication reenters the same canonical lock directory generation, its section
certificate carries a tentative prefix. Every unlocked reader rejects that
generation before walking the manifest. Under the lock, a reader may use it
only if the canonical inputs still match. A publisher that acquires a new
lock generation can certify a matching tentative file by copying it, updating
its certificate and renaming the copy into place. Rollback or a subsequent edit
that changes the inputs requires a strict rebuild. An unrelated parked writer
can coexist with reads of a previously committed, matching generation.

Ordinary readers push only provider selection into the stored-row read.
Sleep-list additionally pushes its day-prefixed `date`/`from`/`to` bounds, but
never a summary-kind filter: composed multi-provider sleep reads shared
recovery/activity keys such as HRV and SpO2. In every reader the composer still
applies date and range filters, ordering, complete cross-provider composition
and limits, preserving prior/next canonical evidence. At the
service boundary an omitted or empty provider array is unrestricted; a nonempty
array normalized to no providers selects nothing.

Multi-provider composition ends in `projectPublicWearableSummaryBundle()`, which
copies the composed plain objects directly instead of stringifying and parsing
each summary. The copy applies the same key policy as
`stringifyPublicWearableProjectionSummary()` (emptied `candidates`, `paths` and
`recordIds`; omitted provenance keys) and the same JSON value results, with
fresh containers. It is not a general serializer: any value outside that plain
shape, such as a prototype other than `Object`/`null`, `toJSON`, bigint or an
over-deep graph, takes the unchanged stringify/parse path and its errors. The
current composer produces only plain objects; it does not define accessors or
proxies, and the copy makes no promise about them. Stored rows, the stored
codec and the stringify function itself are unchanged, so persisted and public
bytes are identical.

Corrections, deletions and timestamp-only changes to wearable inputs
invalidate the wearable file. Even an empty provider filter validates a stale
source. Malformed relevant records propagate their canonical error. A write
after the freshness observation can leave the current request reading a prior
committed generation. The next request checks again.

One `query-freshness` span covers the reader's preflight and any required
locked refresh. Manifest and status subspans are included in that duration.
See the
[ordinary-read and whole-rebuild proof](../vault-usecases/bench/global-projection.md)
for the eight-reader oracle, real CLI/assistant gates, exact byte comparisons,
phase counts and paired workflow measurement. Parent evidence is required before
claiming a measured improvement. The historical
[sleep-list proof](../vault-usecases/bench/wearable-sleep.md) remains unchanged.

### Blood-test lists and Browser Vault reuse

`listBloodTests()` acquires unlimited test events through the existing
`listCanonicalEventEntitiesRuntime()` owner. Fresh entity-section rows remain a
read accelerator; otherwise that owner captures strict current events under the
reentrant canonical lock without publishing any projection. Every stale repeat
re-reads events; no stale facts or new cache is introduced. Blood classification,
text/status/date filtering and stable ordering still precede the final limit.
Malformed selected event sources still fail, including for empty result scopes;
unrelated malformed families no longer force an unrelated global read. A later
explicit global query still performs its necessary validation/publication work.
Generic entity queries and other health collections keep their original policy.

Browser Vault lab rows retain the reported value and unit for each assay.
For total white-blood-cell count, the comparable fields hold thousands of cells
per microlitre. A whole-blood specimen or an omitted specimen is eligible.
When an explicit specimen is incompatible or unrecognized, the comparable
value and unit are null. The closed specimen category contains no source text.
Older publications can have a null category for an unrecognized specimen.

Browser Vault builds one default-visible wearable bundle for source health and
the assistant summary. `buildWearableAssistantSummaryFromBundle()`
expects an already-filtered normal bundle; the existing public vault wrapper
still performs the same filtering and returns the complete original summary.
There is no persistent cache. Raw/default visibility, journal input, cancellation
yields, timestamps and dataVersion hashing are unchanged. This remains correct
whether the upstream source reader returns raw or already-filtered entities.

The proposed single-pass metric aggregation is not implemented: exported evidence
constructors accept noncanonical date strings whose locale equality makes the
unchanged comparator nontransitive. The new cross-producer differential regression
records the concrete parity boundary instead of changing ordering, validation or
adding a fallback. See the [incremental benchmark and proof](../vault-usecases/bench/global-projection.md#incremental-additions-first-packet-versus-this-packet).

### Empty stored-envelope verification

The stored codec reuses only module-private expected-empty JSON strings for the
finite summary metric keys. Each string comes from the same `resolveMetric(key,
[])` constructor and public serializer used by the previous write-side check.
Every actual envelope is still serialized and compared **exactly**, including
field order and unexpected fields; a mismatch still stores the full envelope.
Nonempty verification is unchanged. Stored/public bytes and the SQLite version
are unchanged; no member facts, decoder objects or parsed JSON are cached.
Decoding still constructs fresh objects/arrays for each empty metric and each
read. Call-count tests distinguish removed expected serialization from the
required actual-envelope comparison, while existing codec tests retain sparse,
rich, conflict and fallback coverage.

### Source-health reads

`summarizeWearableSourceHealthRuntime()` (including `wearables sources list`)
reuses `query_wearable_summaries` in the existing
`.runtime/projections/query-wearables.sqlite`. Its section certificate and strict source scope are described above.
After capturing the stored provider rows, the reader composes source health
outside the publication lock.

Source-only publication replaces wearable rows, their shape dictionary and the
wearable certificate together in a new file. Entity and metric files, including
their certificates, `metadata_json` and `built_at`, retain their prior generation.
On a cold vault only the wearables file is created; full status remains stale
until every section publishes.

A non-forced publication of all sections retains current provider rows without
deriving, encoding or inserting them again. An explicit full rebuild forces
wearable publication too. Metrics derive their own evidence from the strict
snapshot. Both read orders, including writes, are covered by the composed
benchmark. All refresh work remains synchronous and uses existing timing phases.

Version 39 isolates these files from the legacy shared projection. Section
schema creation, row insertion and certificate writes share one transaction in
the temporary file. `built_at` records entity publication time; each section's
certificate decides its freshness. Missing/corrupt wearable metadata is stale;
unsupported/unreadable files are replaced on the next read through their owner.
Malformed stored activity evidence fails closed through the existing codec.
Strict canonical errors propagate unchanged, including empty provider filters.
A failed section build leaves its published file byte-identical and retryable.
Earlier sections published during a failed multi-section call remain valid;
capture runs only after all requested publications succeed.

Source health continues to use the ordinary stored codec and cross-provider
composition, not raw canonical health or stored `source_health` rows alone.
Projected HRV counts and cross-provider diagnostics differ from those shortcuts.
The `sourceHealthOnly` composition option skips discarded public day output; the
preliminary health calculation discarded before conflict merging stays removed.
Keep exact ordinary stored-path output equality as the oracle for provider/date
filters, limits, ordering, counts, diagnostics and provenance. No public schema,
routing or staleness semantics change. See the stored-codec, source-health and
canonical-writer tests and the [paired public-usecase benchmark](../vault-usecases/bench/wearable-sources.md).
Cold, repeated and cumulative results, including both composed read orders,
require independent parent measurement; no speedup is established at handoff.

Junction workout-stream facets are grouped by their internal hashed workout
identity during projection rebuild and stored inside the existing
provider-scoped activity summary rows. The runtime activity read stays
date/provider-filtered and never hydrates `query_entities` to answer workout
feature questions. Public power keys end in `Watts`, speed keys end in `Mps`,
and raw workout/source-instance identifiers remain projection-internal.

Meal nutrition has two intentionally separate reads. `readMealNutritionTotals()`
keeps the compact five-metric card contract, while `readMealNutrientTotals()`
returns water plus the bounded supported micronutrient catalog only when a
nutrient question needs it. The nutrient read emits every supported field in a
stable order with `null` for unavailable totals and a per-field contributing
meal count so callers can distinguish missing, partial, and explicit-zero data.
It does not infer unlogged meals or reproduce source-app targets or daily
percentages.

Shared query entity-family metadata now lives on the dedicated `@murphai/query/entity-families` subpath so CLI and contract callers do not need the full query root barrel just to validate record-family flags.

For health registry families, query now consumes the shared projection metadata exported from `@murphai/contracts` instead of maintaining a second per-kind taxonomy table locally.

### Journal mirrored sessions

Journal collapses matching cross-provider session copies within an existing
human event before aggregating activity or rendering Records. Matching requires
an explicit absolute interval, the same activity/sleep classification, duration
and interval endpoints within one minute, and at least 90% interval overlap.
Date-only, floating-time, generic-source, same-provider, and conflicting evidence
remains separate. The direct provider is preferred over an Apple Health relay;
the existing source string lists both providers. Canonical evidence and the
source-record count stay unchanged. The existing 1,500-record bound limits this
in-memory comparison. Existing projection refresh publishes the revised view;
there is no new persisted state or client schema.

## Wearable confidence storage

Metric confidence retains level, candidate/duplicate counts and conflicting
providers; selected values and source/provider fields keep their existing owners.
Per-metric English `reasons` are neither built, stored nor projected. Readers
ignore that field in older compact and full envelopes without a SQLite schema
version bump, database reset or read-time reconstruction. Fresh legacy rows stay
readable. The next canonical source change invalidates the existing wearable
manifest; the next wearable read publishes only wearable summaries and their
shape dictionary. Global entities, metrics and search are untouched.

Activity candidate and session evidence remains necessary: provider-local winners
and selected metric points cannot reconstruct cross-provider ranking or session
overlap reduction. Publication replaces the wearable section file, leaving no retired payload
bytes in its new generation. Other section files are reused when fresh.

### Sleep summary card read

`resolveWearableSleepCardNight(vaultRoot, { wakeDate })` selects one eligible
night by localized wake date from a bounded adjacent stored-date read. It
retains total-only evidence, excludes naps/short/tentative sessions, returns
recovery on the wake date with resting HR from the night's provider when present
(otherwise the cross-provider selection on that date), and optionally enriches absent RMSSD
with canonical SDNN samples inside the sleep window. Night timezone precedes
validated vault reporting timezone. `wearables day` semantics are unchanged.

Apple HealthKit RHR is labeled `Apple Watch` only when the selected reading's
preserved `source.type` is `watch`. Junction documents that its Apple HealthKit
watch tag identifies first-party Apple Watch data; third-party apps remain
`unknown`, and combined data is `multiple_sources`. Those records retain the
Apple HealthKit label and cannot select a device-specific benchmark. A tagged
Apple Watch reading also takes precedence over an unidentified store copy.
See [Junction data attributions](https://docs.junction.com/wearables/providers/data-attributions).
The Health SDK's daily RHR statistics can lack per-reading device identity;
knowing that a watch is connected does not establish the source of such a value.

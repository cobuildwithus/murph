# Device Sync Ingestion Invariants

Last verified: 2026-11-16

## Purpose

These are the load-bearing invariants for how `device-syncd` ingests provider
data through both push (webhook direct-import) and pull (windowed fetch). They
exist because the recurring device-sync defect class was silent data loss: a
path-selection or "usefulness" gate decided *import-vs-skip* and the skip arm
quietly completed without importing or fetching anything.

The ingestion model is now additive: push and pull are complementary, neither
gates the other, and no branch can complete without import-or-fetch. Treat the
seven invariants below as constraints that any change to webhook construction,
resource-job execution, or scheduled reconcile must preserve.

These are durable behavioral invariants. The current owning code lives in
`packages/device-syncd/src/providers/junction.ts` (Junction is the reference
implementation and the only push-primary provider today), with the generic
drain/batch service seam in `packages/device-syncd/src/service.ts`.

## Runtime control callbacks

Hosted connection reconciliation sends apply callbacks only when it has a
connection, credential, source, or local-state delta. An unchanged hydrated
snapshot is already reconciled; it does not need an empty Web callback.

## Invariants

1. **Pull is a floor, not a fallback.** The scheduled `reconcile`/`backfill`
   pass remains due on cadence independently of webhook traffic. Hosted Web
   may finish an unchanged check using the checkpointed content preflight below.
   The runtime floor remains the sole owner of source projection
   (`projectJunctionSources`); a Web preflight does not claim an import or advance
   `last_seen_at`. Non-floor completions may move
   `nextReconcileAt` only *earlier* (min-only clamp), never later; a stream of
   webhooks can never starve or defer the floor. Projection does not own source
   admission: it rereads the live source rows and does not mutate a
   `disconnected` source. Pulls retain the complete upstream provider list for
   provenance resolution, then reread admission immediately before each
   durable summary or timeseries import and remove records for disconnected
   sources. While any source is pending admission, unresolved source-reference
   identities fail closed. Outside hosted Web, a provider with no source row
   remains admitted for legacy accounts. A hosted summary resource operation
   with listed-only admission may share its fresh post-provider Web source read
   between local inventory projection and canonical import admission. Local
   discovery must read SQLite source authority after projection, because that
   projection can disconnect sources. Pass inventory reuse retains provider
   metadata only; later imports still read current source authority. Hosted Web instead
   defers an authenticated, source-attributed Junction event to the existing source
   owner, which may create only a disconnected candidate before live provider
   proof and final locked admission.

2. **Push delivers early; pull guarantees eventually; neither disables the
   other.** A webhook that carries a parseable payload imports inline (early,
   no fetch). The floor still runs later and refetches the same window. Because
   the merge is idempotent (invariant 4), this overlap is safe, but still costs
   provider reads and execution. Webhook execution never consults a polling
   fingerprint to decide whether to import.

3. **Data with a resource degrades to fetch, never to silence.** Junction
   accepts only `daily.data.*`, `historical.data.*`, and
   `provider.connection.created|updated` as work-bearing events. Other events,
   including device metadata, and data events with no inferred resource return
   no jobs. Ingress completes their claimed trace before account/source
   admission and creates no dirty state, freshness observation, or runtime wake.
   Redelivery is a duplicate; the scheduled six-hour reconcile remains the
   recovery floor. The production Junction webhook endpoint is configured by
   hand in the Junction dashboard (Svix): it must set no event-type filter, or
   include `provider.connection.*`, `daily.data.*` and `historical.data.*`. A
   filtered-out type only delays that data until the next reconcile, at most
   six hours, so no monitor checks the endpoint. For data events with an
   inferred resource, a branch that has "nothing to import right now" — empty
   payload, unknown discriminator, oversized payload, unconfigured resource
   with no event-type fallback — marks the connection dirty for the floor (a
   coalescible reconcile over the event window). Every admitted resource job
   ends in import, fetch, or a scheduled floor reconcile.
   The degrade reconcile coalesces on a day-floored window dedupe key, so a
   burst of such webhooks collapses to one floor wake. (Expected edge: a burst
   straddling 00:00 UTC can floor to two days and produce two reconciles —
   harmless, since invariant 4 makes the extra fetch idempotent and Junction
   reads are unmetered.)

4. **Merge and storage are idempotent on `externalRef.resourceId`.** Core reconciles on the
   record's own resource id (the explicit Junction id for summaries;
   resource/source/timestamp for timeseries). Push-then-pull re-imports of
   identical content are skipped, and changed content appends an event-spine
   revision of the same event id (read-side revision collapse keeps one live
   record). Before content reconciliation, core recognizes a strictly matching
   exact delivery by its current id, its metadata-and-importer-receipt-aware
   legacy id, or a deterministic association-revision id. The stored evidence,
   receipt, event-role associations, sample ids, and their current physical
   owners must all match before the delivery can suppress a write. An exact,
   complete delayed-v1 replay is therefore a no-op after a v2 correction, user
   edit, or tombstone. If a later attempt carries evidence that is novel or must
   be retained in a new month, core may append one self-contained raw-only row,
   but it does not relink the protected canonical owner and the next identical
   attempt is a no-op. Missing output state is restored, and an equivalent
   changed canonical owner receives an append-only association revision instead
   of mutating history. A valid exact ingest's stored event output supplies the
   canonical spine id when a missing event must be recreated; ambiguous
   multi-event mappings fail closed instead of minting content-derived ids, and
   outputs attributable to current or protected prepared events are reserved
   before any missing-event assignment. A
   different or deleted replacement owner is not relinked
   to stale evidence. For unversioned provider events, the in-memory event scan
   recognizes previously delivered content as historical; comparable newer
   source versions still flow through normal canonical reconciliation.
   Historical primary-ref entries retain their event-spine owner during that
   scan only when the incoming content fingerprint was previously delivered by
   that owner. A delayed replay therefore resolves after a later revision moves
   its current external ref, while a distinct event that legitimately reuses
   the old ref does not inherit that owner; legacy aliases do not bypass their
   normal compatibility checks.
   Evidence association requires a physically current owner or an event append
   completed by this operation; unresolved planning eligibility alone cannot
   authorize an association. An intentionally raw-only row still converges when
   its prepared deterministic id is physically occupied by a corrected owner.
   One invocation-scoped inspection under the canonical lock owns delivery ids,
   evidence fingerprints, receipts, and event/sample links. The live tail reads
   backward up to 8 MiB, validating the newest 64 rows and prefiltering older
   rows by requested ids and payload hashes. An unproven generic receipt requires
   parsing each row. If the newest row crosses 8 MiB, the reader may finish only
   that row within the 128 MiB journal-row limit plus its delimiter. A proved
   exact replay or complete evidence-and-output match may stop early; otherwise
   one full shard scan supplies both proofs for persistence and append planning.
   A tail budget limit alone never decides evidence novelty. Full scans also
   retain observed ids so a final association id cannot require another scan.
   Repeated deliveries with no new output, receipt, or evidence remain no-ops.
   A multi-part delivery retains only novel parts and their output-role links
   under its deterministic incremental-evidence marker. The marker is a locator,
   never sufficient proof for a no-op or repair. Missing or unsafe proof retains
   the complete incoming evidence set; ambiguous output ownership fails closed.
   A repair delivery also retains the complete received evidence set rather than
   trusting damaged historical proof. A batch whose novel evidence cannot be associated with
   its accepted prepared event, or whose prepared events share one canonical
   owner, likewise remains complete so later repair cannot lose the
   evidence-role mapping needed to reject ambiguity. Evidence for a newly
   appended event revision is always retained even when identical evidence
   bytes were seen before. An
   integrity-invalid exact row repairs once under the deterministic
   association-revision id. A live shard whose
   final complete row lost only its newline receives exactly one delimiter
   before the new row; an incomplete final row rejects the append. Malformed
   newline-framed history may retain one novel delivery only after a tolerant
   full scan proves that no requested id is conflicting or invalid; a requested
   JSON id token inside a malformed row is conservatively treated as invalid.
   First-write canonical results use the same authorized prepared outputs as
   evidence association: an association-safe current owner or an event actually
   appended by the operation. Exact no-ops intersect that same current-owner
   authorization with the validated stored event-output ids. A raw-only row
   whose stored event outputs are empty therefore returns `events: []`, even
   when another current record owns the incoming external ref; a manual edit or
   tombstone is not counted as a newly canonical import, and the result never
   exposes an ambiguous input draft or distinct replacement owner. For a closed
   gz/br/ZIP shard, the same inspection consumes the bounded archive reader through its integrity
   check before any match can authorize a no-op. Missing or damaged evidence
   proof retains incoming evidence only when delivery identity permits it.
   A replay that first crosses a month boundary is
   likewise retained once and then
   dedupes in that new month. Changed and raw-only evidence remains durable. Thus
   importing a record more than once — or via a different path — is overlap-free
   without making polling responsible for deciding what to discard. This is
   what makes invariants 2 and 3 safe, and it is why an import-vs-skip
   optimization is unnecessary: re-fetching is cheap and correct, not a
   correctness risk.

   Junction profile admission and canonical replay stay coupled. Whenever the
   stable profile representation changes, advance the existing device-syncd
   profile normalization revision so a previously checked account receives one
   bounded refresh before returning to one-shot behavior; never rely on the
   importer migration alone to make an already-admitted profile reachable.

   Junction profile timestamp evolution has one closed replay-compatibility
   case inside this same canonical owner. A stable-profile event marked by the
   current created-at normalizer may supersede its generic-normalizer
   predecessor at an equal provider revision only when the persisted provider
   baseline used that revision as `occurredAt`, `recordedAt`, and raw observed
   time, its `dayKey` was the revision's UTC day, the incoming created time is
   earlier, source scope and external reference are unchanged, and replacing
   only the predecessor timestamp makes the canonical content identical. Core
   appends that migration once. A retained live member
   revision adopts created-at only when its occurrence still matches the
   provider predecessor; member-edited occurrence/day placement and member
   revision time remain unchanged. A later stable-profile replay also retains
   a member deletion whose delete time is strictly later than its provider
   revision, while provider-owned tombstones remain eligible for ordinary
   authoritative reassertion. A height, demographic, facet, source, identity,
   or other semantic change at the same revision still fails closed as a
   source-revision conflict.

   The revision bump also re-admits profiles without a stable provider ID, but
   it does not migrate their timestamp-derived identity at an equal provider
   revision. If an earlier `created_at` changes that identity while
   `updated_at` is unchanged, Core associates the exact same-source,
   same-facet, timestamp-only replay with its stored provider baseline and
   keeps the existing event spine as a canonical no-op. This preserves its
   current member revision or deletion and appends no event revision. Multiple
   possible predecessors fail as an alias conflict, and any height,
   demographics, source, or other semantic difference fails atomically as a
   source-revision conflict. The existing strictly newer no-ID migration
   remains the only path that adopts a new timestamp-derived identity.

   Compact Junction timeseries retain that same single-owner rule. Dense
   `glucose`, `blood_oxygen`, and `stress_level` reconcile and direct-resource
   jobs both use closed provider-calendar-date imports; a precise window must
   not publish a partial day under the daily fact or 24-hour feature identity.
   A provider calendar date becomes publishable only after it has closed at
   UTC-12, so UTC midnight cannot freeze a partial negative-offset source day.
   Only dense rows with a provider-supplied clock contribute temporal samples.
   Date-only rows remain daily aggregate inputs and publish a zero-coverage
   feature envelope without fabricated hourly, overnight, rate, peak, or
   episode facts, allowing a complete response to clear older temporal facts.
   Hourly-feature resource jobs may reduce an oversized closed day into
   complete UTC-hour suffixes through the existing scalar continuation. Each
   suffix owns one bounded collection and canonical import; daily-aggregate
   authority and collection caps do not expand. The first uncommitted hour
   survives yielding and retry, and the canonical owner rechecks source
   admission after collection. An oversized individual hour still fails
   without a partial import.
   Sparse `caffeine`, `water`, and `mindfulness_minutes` direct-resource jobs
   retain precise windows because each admitted interval has its own exact-start
   identity, but those precise snapshots emit intervals only. The canonical
   import receipt returns the provider-local day keys that own those intervals.
   When an accepted stable-row correction moves an interval between provider
   dates, the transient receipt includes both the displaced and incoming day.
   Before the precise job completes, it atomically converts every closed
   affected date into one deduplicated existing `resource` job. Each job owns
   exactly one resource/provider date and retries that existing calendar-day
   importer independently, so a failed date, a later correction, or a runtime
   yield cannot erase or restart accepted refresh work. Setup, account, source,
   and credential-epoch transitions keep that same job dormant without
   provider I/O and wake it when authority returns. A calendar job completes
   only when the canonical import receipt names its exact source/resource/day
   daily identity. A successful exact-source HTTP 200 empty response applies
   an explicit zero through that identity; a nonempty response that normalizes
   to no owned daily state stays retryable. The exact calendar-repair snapshot
   also fails before the canonical write if its provider-scoped response is
   structurally incomplete or any target row lacks a valid value, interval,
   source identity, or provider day. Non-object groups or samples cannot be
   silently discarded into a partial set or fabricated authoritative empty
   response, so one surviving row cannot certify a partial complete-set
   revision. The calendar path uses the existing Junction connect-route owner
   to compare provider aliases at authority and response-selection boundaries,
   queries the route's canonical target, and projects selected rows onto the
   account's established persisted source key and provider spelling before
   strict import. Routine calendar imports, direct dense imports, precise sparse
   corrections, and retained calendar repairs all perform that same projection;
   none derives a replacement source key from an execution-local account id.
   If legacy state contains route-equivalent duplicate rows, the oldest keyed
   row wins deterministically so retries remain bounded and stable. Core rejects more than
   64 affected dates before its canonical write, and the provider repeats that
   bound before queue fanout. That path is the sole writer of their
   daily sums, so a UTC-normalized execution window cannot select the wrong provider
   date and a growing precise set cannot
   create an immutable partial aggregate or block a later interval. Every
   scheduled reconcile refreshes the latest globally closed date for the six
   fidelity resources. The account's existing UTC-day gate retains the broader
   seven-day correction sweep across all configured resources without turning
   the hourly floor into an all-resource fanout. Daily sums and dense feature
   envelopes describe a complete
   resource/day collection, so a maximum child-row revision must not version or
   order that set. Serialized complete-calendar imports reconcile those
   unversioned facts through the canonical event spine, where exact replays are
   no-ops and later non-empty set growth or removal remains revisionable. An
   ordinary empty provider collection emits no aggregate tombstone, so it cannot
   delete a previously published fact outside the exact-source calendar repair
   exception above. Explicit
   provider revisions belong only to stable sparse interval identities. One
   versioned interval may supersede a pre-versioning baseline; after that, only
   a strictly newer revision may change it, while stale replay is a no-op and
   conflicting equal or unversioned interval content fails closed. Fetch-side
   fidelity dedupe must preserve provider calendar-date and timestamp-semantics
   differences so those conflicts reach this importer-owned comparison in
   either response order. This keeps
   each compact resolution consistent without a second cursor, watermark,
   queue, schema, or state owner; the already-durable device-job row is the
   calendar-refresh obligation.

   Day-scoped Junction blood-oxygen and stress temporal facts have a narrower
   owner than ordinary daily aggregates. Only a closed date-by-date pull may
   pass transient complete-source-day authority into the importer; precise
   resource windows and webhook imports must not publish temporal features
   from their partial payloads. A complete-source-day import is facet-only: it
   emits no ordinary daily observations, ordinary aggregate evidence, or dense
   feature envelopes, because its vault-local window covers only part of each
   provider calendar day and the calendar-day collection remains the sole
   writer of those ordinary identities. Authorized vault-day fetches require a
   structurally complete grouped provider collection: a successful payload
   without a grouped envelope — including generic, legacy, and raw SDK-parse
   fallback bodies — is a retryable incomplete collection, and a delivered row
   that cannot normalize into an owned source, usable value, and the target
   vault day fails the import retryably before any canonical write. A
   structurally empty grouped response remains the only valid authoritative
   empty. Complete-source-day authority accepts exactly one anchored timestamp
   language, owned by a single importer-side strict parse that yields
   semantics, day membership, and temporal-instant eligibility together and
   admits only valid Gregorian calendar instants — real dates (leap years and
   month lengths proven, never normalized), in-range clock and offset fields,
   and fractional seconds preserved into the resulting instant: a pure
   `YYYY-MM-DD` date proves day membership with zero temporal coverage; a
   floating datetime with an `HH:mm` clock (optional seconds and fraction,
   omitted seconds resolving as zero) contributes a vault-local instant; a
   supported absolute ISO-8601 value ending in `Z` or an explicit offset
   contributes the exact instant derived from its validated parts, never from
   permissive runtime date parsing. The full raw value must be consumed — a
   valid prefix with trailing unsupported text, an impossible calendar or
   clock value, contradictory semantics, or a floating clock that does not
   resolve to exactly one instant in the retained authority timezone — a
   spring-forward gap or a fall-back repetition — fails the import retryably
   instead of fabricating, collapsing, or laundering an instant. The temporal replacement
   domain keys on the stable Junction import identity derived from the external
   account, never the machine-local account row, so hosted cold restores retract
   and replace the same facets they seeded. Under complete-day authority the
   provider filter reuses that same strict parse and excludes only rows it
   proves belong to a different valid calendar day, and only when the raw
   shape and the record's declared timestamp semantics agree on absoluteness;
   a row the parse rejects — or whose declared semantics contradict its raw
   shape — stays in the collection so the importer fails the day closed
   instead of certifying a laundered partial or empty replacement. Complete-source-day
   imports never reach the generic provider-snapshot evidence fallback: they
   persist only adapter-produced compact evidence, so a day with zero temporal
   samples carries the authoritative set with zero evidence parts and retains
   no request body. Authoritative reassertion is scoped to provider-owned
   retraction tombstones, which carry the set's explicit version marker; a
   member-authored deletion preserves the member's unversioned reference and
   survives authoritative replay permanently. The authorized result
   treats the fixed feature facets as an unversioned replacement set whose
   ordering authority is the serialized authoritative-set seam itself: a facet
   declared current with identical live content is a no-op, an omitted facet
   uses the existing canonical event retraction seam, and a facet declared
   current over its own retraction is reasserted as the next serialized
   event-spine revision. The import wall clock is not a facet source version,
   so unchanged replays append nothing, and an ordinary versionless delivery
   without complete-day authority can never resurrect a retracted facet. Thus a
   later insufficient or capped day removes stale derived facts, and retries
   converge without another queue, merge store, or lifecycle owner. Date-only
   and floating provider responses are filtered by raw calendar day only under
   that complete local-day authority; absolute timestamps use the exact UTC
   bounds, and precise partial windows do not manufacture instants with the
   worker process timezone. Generic account completion does not satisfy this
   resource-specific proof. For temporal resources, the configured reconcile
   horizon is clamped to `1..14` authoritative local days. Reconciliation queues
   the whole horizon newest first, with no inline temporal collection. The
   provider-owned `junctionTemporalSweepV1` metadata hash covers the newest
   eligible day, timezone, resources, horizon, and stable provider roster and
   availability. Equivalent hourly passes skip the broad sweep; a changed scope
   schedules it again. This scheduling marker and its children commit atomically
   through existing local job completion. Hosted SQLite is excluded from workspace
   snapshots: the existing retained wake carries the marker with its exact jobs.
   Control-plane publication keeps the previous marker until an incoming retained
   wake or the post-checkpoint completion fence proves durable recovery. A crash
   before checkpoint replays the original root; a cold restore after checkpoint
   recovers both queued work and suppression under the existing connection epoch.
   Warm hydration marks a differing local sweep hash as unpublished progress so
   the accepted comparison baseline remains the actual Web metadata, including
   after an applied control update loses its transport response.
   Missing or unrecognized metadata schedules safely. The marker is never health
   completeness or source authority, and ordinary reconciliation is unchanged.
   Oxygen/stress data-event execution also schedules affected local days within
   the rolling feature horizon, plus up to three days awaiting the existing
   24-hour lag. These future jobs become available only after day end plus lag.
   An event batch cannot grant day authority: its child fetches the entire day.
   Existing account execution fencing orders an event received during a fetch
   after that fetch; enqueue then recreates a terminal day job. Queued/running
   coordinates coalesce bursts and retain retries through restart. Daily safety
   sweeps repair missed events and late provider changes. Data outside this
   feature horizon retains ordinary ingestion rather than expanding temporal
   recovery indefinitely.
   Enqueueing any temporal child sweeps terminal rows in that account's temporal
   namespace inside the same transaction, keeping retained execution history
   bounded. Succeeded and dead rows can be recreated, while failed, dead, or
   yielded work never grants authority. Temporal children never advance generic
   account completion or suppress ordinary collection. Each full sweep schedules
   at most 28 resource/day jobs plus one ordinary reconcile follow-up, for 29
   serialized rows. Each child performs at most one canonical import transaction,
   while the provider transport independently caps the collection at 100 pages
   and 25,000 records with no more than three attempts for each page request.
   The existing one-running-job-per-account fence bounds composition with other
   device work. The ordinary completion optimization remains limited to
   non-temporal resources. These rules do not relax the no-full-timeseries
   retention boundary; base daily observations and compact evidence remain the
   only non-temporal outputs.

5. **Louder, never quieter.** Drops and skips surface as persisted
   `device-sync.job_failed`/skip metadata. But observability is not recovery:
   the persisted signal exists to explain *why*, while the floor (invariant 1)
   is what actually recovers the data. A change may make ingestion louder
   (more imports, more visible skips); it must never make it quieter (a new
   silent skip, a deferred floor, a gated import).

   Eligible hosted webhook imports emit a best-effort
   `device-sync.import_completed` runtime log after the canonical job succeeds.
   At ingress, the new timing fields on the existing dirty-resource carrier
   reduce provider event time to a coarse event-to-send delay bucket, compute
   the verified signed-envelope send-to-receipt duration, and preserve the
   earliest Murph receipt long enough to derive receipt-to-import duration
   after import. A timing-only source field carries attribution without
   participating in dirty-resource identity, counters, provider job payloads,
   or executor routing; execution `sourceProviderSlug` retains its existing
   meaning. This reduction applies to the timing carrier and runtime log;
   pre-existing ingestion fields still use provider occurrence for dirty-window
   and clean-transition wake ownership. Coalesced hints
   keep the slowest upstream bucket, longest signed delivery, and earliest
   receipt without pairing timestamps from different events. Source attribution
   coalesces only when every timing hint agrees; conflicting sources are omitted.
   The runtime log contains only the coarse upstream bucket, connector provider,
   normalized source provider when known, job kind, provider-send-to-receipt,
   receipt-to-import, queue, and execution durations. `provider` names the
   executor/transport owner, while `sourceProvider` distinguishes Garmin,
   Fitbit, and other Junction-backed sources and falls back to the connector for
   direct integrations or unknown Junction sources. It deliberately omits raw
   stage timestamps, event/resource semantics, counts, and exactly reversible
   event-origin intervals. Missing or negatively ordered clocks omit only the
   affected measurement. The runtime timing association is pass-local, so a
   compact job that remains queued or retrying beyond its admitting pass can
   later succeed without a completion event. This telemetry is buffered and
   cannot delay acceptance, import, or the pull floor; it is not a recovery
   owner or an exhaustive import ledger.

6. **Historical completion is source/resource coverage, not account-level
   traffic.** A useful activity record cannot complete an advertised sleep
   obligation, and one connected source cannot satisfy another source's
   obligation. Junction connect-window backfills derive high-signal daily
   `(source provider, resource)` obligations for activity, sleep, and
   `sleep_cycle` from fresh availability and Junction historical-pull state.
   Recognized SDK sources such as Apple Health participate independently of the
   Link-only provider filter. Availability is capability evidence, not proof
   that sparse resources such as workouts or body measurements should contain a
   row, so those resources do not become absence obligations.

   Junction timeseries history follows the exhaustive static policy beside the
   provider executor. Dense daily aggregates (`blood_oxygen`, `stress_level`,
   `hrv`, `respiratory_rate`, and `glucose`) retain the bounded 14-day initial
   window. Sparse daily aggregates (`afib_burden`, `vo2_max`,
   `heart_rate_recovery_one_minute`, body and basal temperature resources,
   `sleep_breathing_disturbance`, `caffeine`, `water`, and
   `mindfulness_minutes`) use the summary-history window, 180 days by default.
   Every date-mode timeseries request owns one complete provider calendar date,
   so offset timestamps on opposite sides of UTC midnight reach the importer
   together during both migration and normal reconcile. A provider-bearing date
   with any row rejected by the canonical aggregate parser retries only that
   date on the existing bounded ladder before it becomes terminal.
   Historical-pull status is re-read at the first date and before
   coverage. An exact-record scan whose first date observed a pending pull
   carries that observation through every continuation and cannot close
   coverage until a later scan starts ready. Source matching canonicalizes supported connect-route aliases on
   both the persisted and introspection sides before applying the status table:
   A matching pulled entry owns contradictory envelopes: `success` permits
   terminal empty history, nonterminal state waits, and explicit failure remains
   uncovered. Explicit `not_pulled` is no obligation only without a pulled entry.
   Unavailable, malformed, or unmatched introspection can close only after a
   canonical historical observation. Before coverage closes, the
   migration recomputes the live reconcile-window boundary and appends the
   uncovered segment; delayed continuations repeat that same derivation, so
   stable dedupe cannot freeze a middle gap.
   Blood pressure and notes retain their existing extended policies. An
   explicit timeseries-window override governs both classes.

   Extended work is admitted only for a persisted connected source that
   advertises the exact resource. Each `(source provider, resource)` migration
   keeps the existing one-day fetch continuation and per-account serialization.
   Rollout-added resources end at the current UTC day so existing connections
   receive one migration; blood pressure remains anchored to source first-seen
   time. Source-scoped completion is stored in connection metadata. All extended
   timeseries resources share one fixed-width, versioned source-by-resource
   matrix in an existing blood-pressure or note coverage slot. Its append-only
   route slots cover every configured Junction source within the 256-character
   scalar bound, and deployed blood-pressure and note values remain legacy read
   inputs. The packed bits carry no resource generation, so the matrix
   envelope generation retires them: the previous envelope stays a read input
   without its weight column, which it certified while fetched weight rows
   were being dropped, and every other bit it holds stands. An unrepresentable
   route fails before history egress instead of advancing coverage. Blood pressure retains exact per-reading repair and notes
   retain complete-fetch semantics. No second queue, retry store, or persisted
   lifecycle owns this history.

   The importer is the sole owner of raw summary semantics. Historical coverage
   consumes the bounded `(source provider, resource)` normalization evidence
   emitted by the canonical adapter instead of maintaining a second metric
   parser. Junction historical-pull state is authoritative when available:
   `success` completes an obligation even with zero rows and provider-specific
   ranges, while `not_pulled` creates no obligation. Scheduled, in-progress,
   retrying, unknown, malformed, or unavailable state remains pending. Bounded
   canonical normalization evidence and authenticated old-window push evidence
   are the fallback when introspection is unavailable.

   The versioned scalar in connection metadata owns aggregate coverage status,
   attempt count, and the daily observation cadence across every unresolved
   source; there is no per-source retry state or second retry store.
   Advancing its generation re-reads history; it does not re-open a settled
   outcome. A connect window that reached `complete` or `exhausted` under an
   older generation runs one summary re-read, over the connect window and on
   to the start of the reconcile window, because a source that joined after
   the connection date had its history fetched then. That run reads no
   timeseries, queues no timeseries or temporal work, leaves the temporal
   sweep marker alone, keeps the stored outcome unless current evidence proves
   an exhausted window complete, and preserves an exhausted window's reconnect
   markers until it finishes. A window still `retrying` under an older
   generation restarts its ladder with the ordinary full backfill. A
   nonterminal source keeps that aggregate status `retrying` at the saturated
   daily cadence even when another source has reached a provider-specific
   recovery outcome. The durable reset-required fact belongs to the Garmin
   connection-source row. Once the shared observation ladder is saturated, an
   explicit `failure` for every still-pending Garmin obligation may set
   `HISTORICAL_DATA_RECONNECT_REQUIRED` on that source while aggregate metadata
   remains `retrying` for another provider. Successful Garmin historical
   coverage clears the Garmin marker independently; it does not complete or
   defer another source's cadence. Current ingestion and late canonical webhook
   import remain active in every state.

   Hosted execution hydrates the control plane's persisted connection-source
   rows before running provider jobs, so an empty provider response can still be
   attributed to the source the member connected. At the hosted authority
   boundary, aggregate metadata and source recovery rows are applied according
   to those separate owners in the same connection epoch. Aggregate `retrying`
   cannot suppress a saturated Garmin marker, and aggregate `exhausted` is not a
   prerequisite for that marker. Existing connection and source version fences
   reject stale updates before either owner advances. Restarting the Garmin
   export is an explicit member choice through the existing settings flow:
   confirm the connection-wide disconnect, then reconnect Garmin. That reset can
   disconnect other wearables on the same Junction connection, so the UI and
   assistant must explain the scope before confirmation. If provider-side
   deregistration fails, the cleanup credential and source ownership remain
   nonterminal so disconnect can retry, and the member must remove the
   connection in the Garmin account before reconnecting.
   That unfinished-reset state rides the connection's existing
   durable error code (`HISTORICAL_RESET_REVOKE_FAILED`), so the settings and
   connect surfaces keep projecting the manual-removal guidance across refresh
   until a fresh established connection clears it; there is no separate warning
   store. Junction source-only writes carry the same connection-epoch fence as
   account writes. Hydration and hosted job-time source listing resolve Junction
   sources by semantic provider identity, retain the established local source
   key and spelling, and use one source-state consolidation rule: the newest
   valid `lastSeenAt` owns status, errors, and availability, equal-timestamp
   lifecycle conflicts fail retryably, and `lastDataAt` merges independently as
   monotonic arrival evidence. The persisted Web row is the sole owner of an
   exact source's `firstSeenAt` authorization epoch. When that exact row advances,
   hosted hydration replaces the prior local lifecycle, coverage, and arrival
   fields instead of consolidating them; runtime callbacks must match the current
   epoch and cannot rewrite it. An accepted same-epoch alias reconnect therefore
   replaces an older fence before its first new payload without discarding
   historical arrival evidence, so hosted/local keys or timestamps cannot create
   competing source owners. Future aggregate-progress ownership comes
   from the versioned status scalar rather than today's window fields; opaque
   future progress and evidence remain unchanged while canonical webhook import
   continues.
   Disconnect captures its connection and credential epoch atomically, then
   rechecks `connectedAt` and OAuth `tokenVersion` under the existing mutation
   lock. Setup-failure cleanup similarly compare-and-sets the captured
   `updatedAt` epoch. Seeded connection flows carry that same revision in their
   one-time state and recheck it inside the existing upsert transaction, so an
   old callback cannot adopt, replace, or fail a newer reconnect. Stale work
   therefore cannot clear a newer local connection or token. A replacement
   `connectedAt` epoch also supersedes every connection-epoch-scoped durable
   effect: Web revalidates webhook admission and clears old fetch/control dirty
   work under the connection lock and dirty-marker row lock, while runtime
   hydration retires matching queued, retryable, and leased jobs inside the
   credential-replacement transaction. Already accepted import carriers that
   do not consume the replaced connection credentials remain pending:
   Oura/WHOOP/Strava tombstones, companion HRV and health metadata, and Junction
   summary payloads whose inline source provenance is sufficient for direct
   import. Inline-looking Junction jobs that must fall back to a provider fetch
   remain connection-epoch scoped. Junction owns that exact inline predicate
   beside its importer-backed executor. Web derives the same authority while
   preparing each encrypted dirty payload and persists only the resulting
   boolean beside the ciphertext. The dirty store privately completes
   compression, secure-box sealing, and any lazy Junction classifier load
   before a store-owned transaction; callers cannot supply prepared bundles.
   Consent-gated webhook and companion admissions first use a short member and
   connection/source authority transaction, then do payload-bearing work outside
   every database lock through a request-local non-serializable store capability.
   Their final transaction reacquires the same admission locks, re-reads consent
   and exact connection/source authority, and consumes the capability only if
   the dirty-marker snapshot and, for payload work, device-domain root are
   unchanged. Compact-only webhook hints do not mint a dirty crypto capability:
   the preflight reads only whether the marker is expected to cross clean-to-dirty,
   the canonical dirty store owns the final in-transaction update and actual
   revision, and only an unexpected clean transition triggers a full replan.
   Exact source admission reads use the connection id, provider slug, connected
   status, and disconnect-fence predicate in SQL and return at most one minimally
   projected candidate per check instead of hydrating connection-wide history.
   Clean-to-dirty mailbox crypto is prepared outside the locks and revalidates
   its exact ingress root in the final transaction. One fresh-cache full replan is allowed on
   preparation drift, including the shared domain-root mismatch emitted by the
   mailbox owner; repeated drift fails retryably. Built-in webhook providers
   admit at most two dirty resources in one delivery (the Junction connection
   event is the maximum), while companion admissions carry exactly one. Web
   rejects a larger provider batch before admission so the composed preparation
   and transaction bound cannot grow silently. A withdrawal that commits
   during preparation therefore prevents every durable payload, receipt, signal,
   trace-completion, and wake mutation. On a replacement epoch, the ordinary non-null path uses only a marker
   compare-and-set plus set-based deletion of rows classified as
   credential-scoped. Nullable rows left by mixed-version writers are the one
   transitional exception: Web classifies at most 800 of them inside the
   existing member-row transaction, after the health-data consent re-read and
   after locking the dirty marker, so completed withdrawal orders before any
   legacy decryption and both reconnect and acknowledgement take the marker
   before touching payload rows. More than 800 null rows fail retryably until
   runtime acknowledgement reduces that backlog.
   Hosted runtime
   hydration still loads the classifier per turn and passes it into the existing
   SQLite credential-replacement transaction. Both paths keep provider/importer
   modules out of their static boot closures. Recovery does not use an automatic export endpoint, operator
   action, or vendor support.
   Hosted runtime account hydration keys by the control plane's opaque hosted
   connection id before mutable provider identity. A terminal privacy scrub
   therefore updates the same local account instead of leaving the old account
   runnable. An unbound legacy account with unsanitized identity may be adopted
   through its unique provider-plus-external-account match. Once a terminal
   privacy scrub leaves only opaque identity, fallback adoption requires one
   exact provider-plus-connection-epoch candidate. If an older runtime already
   has one original-plus-opaque fork for that tuple, hydration transactionally
   moves its sources and jobs onto the hosted-bound row and deletes the
   credentialed orphan. Additional or opaque siblings, provider changes, and
   collisions with a second account fail closed.

7. **HRV method semantics survive import and reprojection.** HealthKit's
   standard HRV quantity is SDNN (`hrv-sdnn`); the direct WHOOP 5/MG BLE result
   is a beta overnight pulse-rate-variability RMSSD estimate
   (`whoop-ble-overnight-prv-rmssd`) with no generic `hrv` or biomarker alias.
   The existing provider resolver continues to select at most one daily
   `hrv-rmssd` point across WHOOP Recovery, Oura, and other provider evidence.
   The beta companion series does not compete or aggregate with either series.

   After one explicit enrollment, the phone continuously subscribes to the
   WHOOP 5/MG pulse-interval stream and owns a fixed `00:00–08:00` local
   civil-time schedule. It freezes the timezone rules for each night, so later
   timezone changes cannot move a retained occurrence. A fully traversed night
   is bounded to 84...108 completed five-minute windows: typically 84, 96, or
   108, with intermediate counts such as 90 or 102 for half-hour transitions.
   It reduces intervals into non-overlapping windows with
   method `prv-rmssd-5m-mean-scheduled-0000-0800-local-v1` and uploads only the
   strict six-field nightly envelope: `schema`, `methodVersion`, `nightDate`,
   `rmssdMs`, `completedWindowCount`, and `acceptedWindowCount`. Exact capture
   timestamps, duration, timezone details, coverage milliseconds, raw packets,
   intervals, packet timestamps, device identifiers, and per-window values
   never enter ingestion. The phone owns the per-window accepted-duration
   policy; web verifies the closed summary shape, at least 48 accepted windows,
   and at least 50% accepted completed windows.

   The backend owns no capture scheduler. iOS may persist only one protected,
   schema-versioned scalar checkpoint containing the frozen night/schedule
   identity, next window position, completed/accepted counts, and accepted
   RMSSD sum, plus an outbox of at most three already-derived strict envelopes.
   First admission accepts night dates from three UTC dates behind through one
   UTC date ahead, so all three outbox entries remain admissible when the
   member's local date trails UTC without uploading a timezone.
   The exact app-scoped CoreBluetooth peripheral UUID may persist in that
   protected state solely to restore the enrolled band; it never enters
   ingestion or logs. An incomplete window is discarded across a process gap;
   raw intervals, partial-window state, per-window values, WHOOP account
   identity, and every other band identifier remain memory-only. One continually
   postponed local watchdog notification may remind the member to reopen Murph
   when callbacks stop. Normal backgrounding needs no nightly action, but
   force-quit prevents BLE relaunch until the app is opened again.

   Local direct-BLE enrollment and hosted Junction authority are separate. The
   Connect WHOOP control enrolls only the CoreBluetooth band and does not send
   hosted `connect`. Known same-member passive SDK repair sends `resume`; a
   fresh or unproven installation omits intent and lets durable server state
   decide. Exactly one established provider row resumes, zero provider rows may
   establish the first lane, and terminal or ambiguous state rejects without
   mutation. Only a future visible hosted-health/Junction Reconnect action may
   send `connect` and create/reactivate the lane. Data ingress and retry-outbox
   drain likewise carry no connection lifecycle authority.

   The first strict envelope owns `(connection, nightDate)` in a 30-day,
   64-row-per-connection receipt window. Exact replay is a no-op and changed
   content conflicts. Every accepted envelope carries a verified SHA-256
   admission identity from encrypted web staging through local dedupe and
   importer external identity. Receipt cardinality is connection plus
   `nightDate`; canonical cardinality is vault plus source (`whoop`) plus
   `nightDate`. That produces one immutable summary-grain event with a
   synthetic 12:00Z `occurredAt`, no event `timeZone`, and no reconstructed
   capture time.

   The encrypted hosted payload remains authoritative until canonical import
   succeeds, including across runtime yield, cold restore, lease expiry,
   disconnect, and hosted refetch. Canonical-owner failures retain and reclaim
   the same local retry row beyond the ordinary attempt fence; they never mint
   replacement dead rows or a tight hosted replay loop. Only canonical success
   or the exact structurally invalid terminal result acknowledges the hosted
   payload. Generic provider rows keep their existing executed-success or
   terminal-failure acknowledgement policy. While provider revocation is in
   flight, `DISCONNECT_IN_PROGRESS` still rejects runtime connection, local
   state, credential, source, and heartbeat mutations under the connection
   lock, without cancelling already accepted credential-free import work.

## Coalescing full pulls with active webhook work

An active hosted Junction webhook pass with admitted dirty jobs may bring the
next full reconciliation forward by at most thirty minutes. It uses the same
account-scoped scheduler, durable jobs, retries and checkpoint publication.
Webhook arrival alone never delays the pull floor or refreshes the complete
content proof. The ordinary sweeper remains responsible when no such pass runs.
Foreground yielding remains higher priority.

## Hosted scheduled content preflight

Only the ordinary global due sweep can avoid a container wake using
`junctionReconcileProofV1`. The provider computes a keyed digest over actual
summary records, the latest globally closed calendar-day collections normally
pulled hourly, configuration, provider inventory, and admitted source lifecycle
facts. Object key and outer collection ordering are ignored; values and nested
array ordering remain significant. Counts, newest timestamps, and Junction
introspection never prove absence of changes. No raw provider records are stored
in control metadata or telemetry.

A bounded scalar proof carries its original rolling summary start, expiry,
source/configuration binding, digest, and vault timezone. An optional sixth numeric
field records a future history deadline only when the restored runtime's bounded
scheduler lookup proves every current history root already has a queued owner
and all retained jobs are in the future. The deadline cannot exceed proof expiry.
It travels with the exact retained jobs through the existing checkpoint fence;
Web still compares content and live authority before avoiding a cadence wake.
Missing or expired deferral retains normal history admission. Legacy readers
reject the extended proof and fall back to ordinary work. Summary continuations
carry partial proof in their existing job payload. Only successful completion
of all ordinary summary/calendar work can write the final local metadata. Web
publication is withheld until the existing checkpointed wake/completion fence
proves durable recovery. Warm hydration retains unpublished progress without
turning it into a hosted baseline; old continuations lacking proof still import.
After the post-record checkpoint, a successfully reconciled current admission
publishes its provider cadence and completed proof even while future jobs remain;
the mailbox keeps their exact retry hints and time. Yielded passes and restored
recording state have no transient publication authority. An exact same-epoch
retained wake can also recover already checkpointed cadence on the next admission,
capped by its hint and any earlier local due time. Newly produced progress stays
withheld until its own checkpoint.

Web refetches the same summary start through current time, retaining older rows
rather than shrinking the comparison window. It uses complete collection
responses and existing calendar filtering. Proof expires at the earliest next
UTC midnight, global provider-day closure, vault-local midnight, or the next
fixed-lag temporal-authority boundary across an offset transition. The digest
also binds the original start, expiry, and timezone, so edited scope cannot
reuse matching record evidence. Binding version `junction-reconcile-v2` recognizes
SDK-decoded sleep-cycle and menstrual-cycle collections as records; a v1/v2 mismatch requires
ordinary reconciliation. Both runtime imports and Web comparisons accept the
wire `sleep_cycle`/`menstrual_cycle` and SDK `sleepCycle`/`menstrualCycle` keys, including valid empty arrays,
while strict preflight still rejects missing or malformed collections. Expiry and
pending scheduler-owned history/recovery cause ordinary execution. New config,
source lifecycle, or provider inventory changes also require the runtime. A
future change to comparison/normalization semantics must advance the binding
version; daily repair remains the independent recovery floor.

The sweeper checks ordinary Junction candidates while probe time remains;
there is no separate preflight-count cap. The existing five-worker recovery
executor and selected-cohort limit bound fanout. Probes share the Web recovery
deadline and stop six seconds before its 22-second budget ends, leaving time for
ordinary wakes. Each probe retains two simultaneous summary units and collection
page limits. Web checks current member access, consent, connection/source state,
dirty payloads, mailbox counters, and checkpoint continuation frontier before
provider egress and again before a cadence-only compare-and-set. Existing
member/connection, mailbox append, and workspace locks serialize the final
decision; provider and securebox work stay outside transactions. Missing
proof/authority, accepted work, failed or incomplete reads, provider timeouts,
and failed CAS keep the ordinary wake.
A valid checkpoint-owned continuation behind the settled mailbox frontier does
not block ordinary content comparison: its retained payload and workspace wake
remain untouched. The bounded, strictly increasing continuation sequence list
is included in authority revalidation. Missing or malformed ownership still
falls back. An explicitly empty admitted source inventory can reuse a completed
proof; absent source authority cannot. Live inventory and source additions still
invalidate the binding or final source fingerprint.

The existing 16-field metadata envelope prioritizes historical coverage, profile
completion timestamp/revision, completed content proof, and temporal sweep
progress over diagnostic counters on success and failure writes. Retention
priority does not expand historical merge authority or revive a stale proof
during hydration. Diagnostic patches cannot erase already completed work.

The recovery route intentionally reaches the existing provider registry only
through this preflight; other control-plane routes and recovery paths retain
their provider-free package graph. Continuation proof is declared in both the
provider manifest and the generic hosted job-hint reader's closed field set.
Changed results use the existing durable scheduled wake and canonical importer;
that path intentionally refetches instead of adding another payload store.

The sweeper's `preflight` aggregate reports attempted/eligible comparisons,
reasons, avoided wakes, logical collection reads, decoded record count/bytes,
provider elapsed time, and outcomes by last-webhook-age bucket. `avoidedWakes`
counts only successful cadence CAS, not observed equality, cold starts, or
billing savings. Compare complete unchanged/changed results within each age
bucket before changing cadence; track timeout, history, missing/expired proof,
and authority exclusions separately. Pull frequency is unchanged by this feature.

## Consequences for changes

- Do not reintroduce a usefulness/import-vs-skip gate on the webhook path. The
  downstream normalizer decides meaning; the ingestion layer's only job is to
  import every parseable record under its own resolved source provenance, or
  degrade to the floor.
- Do not add `projectJunctionSources` to the direct-import path. Projection
  rides the floor only, preserving the deliberate `user/providers` decoupling.
- Push-primary cells (Garmin sleep/sleep_cycle, deletions/tombstones) rely on
  inline import being authoritative because REST is stale or empty for them.
  Never remove their inline import "carrier"; the floor fetch is best-effort
  there and may legitimately return empty.
- Per-resource webhook recovery must coalesce on the shared dirty-state key
  (one floor wake per clean→dirty transition), not emit a unique-window job per
  webhook, so bursts do not fight storm-coalescing.
- Do not replace historical coverage with a single `has any records` flag, a
  per-resource job fan-out, or another retry store. The exact-window job,
  scalar connection metadata, and provider-owned bounded ladder are the one
  recovery path.
- Every import path for one timeseries resource must stamp the same source
  instance id, because every canonical id hashes it. A reconcile or backfill
  that stamps a different one than the data-webhook fetch stores each sample
  twice. `packages/device-syncd/test/junction-timeseries-source-identity.test.ts`
  runs every resource through both paths.
- A sleep session's total and stage minutes are owned by the provider's session
  id, which a sleep cycle names as `sleep_id`. The coverage window is the key
  only for a record that carries no session id. A superseded window ref moves a
  stored record across once, to one session: when an import holds several
  sessions for one window, the session whose values the record holds takes it
  (the first when none or several do) and the others start their own. The
  window a session claims first moves through the session's first event in the
  import, even when that copy names a rewritten window, but only in place of a
  new record: an event that already reaches a record keeps it. Any other window
  the session owns stays a stale copy, and no other session takes it. A record
  the member deleted stays deleted, and each session imports as a new record.
  Once the session owns a record, a window ref names at most a stale copy and
  must not merge two live records.

## Related docs

- `docs/device-provider-compatibility-matrix.md` — per-family pull/push
  expectations and the push-primary column.
- `docs/device-sync-hosted-control-plane.md` — hosted control-plane direction.
- `agent-docs/RELIABILITY.md` — reliability guardrails and failure-mode policy.

## Fitbit to Google Health authority replacement

- `fitbit` and `google_health` remain distinct persisted Junction authorities while the browser projects one Fitbit / Pixel Watch card. Google Health imports as an ordinary connected source without a legacy-history, resource-parity, fresh-fact, day-close, or canonical-coverage gate. Retained Fitbit and Google Health base facts may overlap; the generic wearable, metric, and board readers resolve the displayed day or series.
- Exact-source historical jobs keep their existing authorization source slug and `firstSeenAt` binding through retries and continuations. Reauthorization advances the Web-owned source epoch. Jobs bound to an older epoch fail their next admission or lifecycle check; a source-bearing, bounded, data-less historical fetch is admitted for any connected source, including Google Health. Neither it nor a source-unknown webhook is a data-arrival fact. Inline data whose source cannot be established stays retryable when multiple live sources could have written it.
- The runner checks current source and lifecycle authority at job admission. No job admitted after Fitbit is terminal starts a source-scoped Fitbit provider pull; a job already past admission may finish its fetch, and canonical import filters the terminal source. Runner source projection cannot restore Fitbit. A Fitbit fact prepared before Web confirms revocation may commit afterward as source-specific overlap without blocking Google Health. Accepted canonical imports retain source/resource receipts for import signals. A later complete-day temporal import may replace derived facets from either source while retaining base facts.
- Google Health authorization starts the existing Fitbit revoke attempt, and bounded hosted maintenance revisits authorized pairs. The wake-local pass drains pending dirty work; Web refuses cutover while dirty work remains, then uses the existing connection lock, exact claim, provider revoke, definitive access check, and terminal source update. If revoke fails and a definitive check confirms Fitbit remains active, restore its active row for retry. If that check fails, keep the claim fenced for recovery. Once Fitbit is terminal, a later Google Health disconnect does not reactivate it; reconnect Google Health instead.

# Hosted Workspace File Count

Status: frozen current contract

## Why This Exists

Hosted execution restores a local workspace from an encrypted snapshot, runs the
normal Murph runtime, then publishes the next encrypted workspace checkpoint.
That checkpoint path has to enumerate files, classify paths, stream a tar
archive, compress it, encrypt it, upload it, and later reverse that process on
restore.

Many tiny files are expensive even when the total byte count is modest. They
increase filesystem metadata work, broad directory walks, tar header overhead,
cleanup cost, and restore latency. They also make it harder to reason about what
state is portable, what is private, and what should be excluded from hosted
snapshots.

File count is therefore a hosted-runtime budget. New features should treat it
the same way they treat payload size, foreground latency, and secret exposure.

## Invariant

Routine hosted work must not create an unbounded number of files inside the
restored workspace. A new file family is acceptable only when it is one of these
things:

- canonical product truth owned by the vault contract
- durable operational continuity that must survive restore
- a bounded derived materialization with a documented rebuild or retention story
- temporary scratch state under an excluded cache or tmp path

If a side effect can happen once per message, turn, retry, token chunk, provider
sample, attachment part, log line, status update, or diagnostic event, it must
not map directly to one durable workspace file without a hard cap and cleanup
policy.

## Design Rules

- Prefer existing append-only JSONL shards, compact status documents, owner
  manifests, or SQLite stores over loose per-event files.
- Shard by coarse owner or time window, not by every observed event. Monthly or
  owner-scoped files are usually easier to snapshot than thousands of sibling
  event files.
- Batch, append, aggregate, sample, or coalesce logs and diagnostics. Logging is
  not a reason to create a new file for every runtime milestone.
- Keep generated and derived artifacts under an owner directory as one
  versioned bundle, or with a manifest and a bounded artifact count. Do not
  create open-ended sidecar trees.
- Put ephemeral intermediates under `.runtime/cache/**` or `.runtime/tmp/**`,
  and make their hosted snapshot exclusion and cleanup explicit.
- When many small facts need queryability, use a projection or store with a
  migration/compaction seam instead of loose files.
- When a file family must be durable, define its maximum expected file count per
  run, per user, or per retention window. Also define rotation, pruning, or
  compaction before the feature lands.
- Keep exact manifests or indexes where possible so snapshot planning can avoid
  broad discovery work.
- Do not use a separate artifact object or checkpoint sidecar for each raw file
  unless a concrete product or reliability requirement proves the single
  encrypted workspace snapshot is insufficient.

## Review Gate

Before adding any new write path under the restored workspace, answer these
questions in the implementation notes, docs, tests, or code comments near the
owner:

- What state class is this: canonical, durable operational, rebuildable
  projection, or ephemeral scratch?
- Is this path included in hosted workspace snapshots? If not, where is the
  exclusion enforced?
- How many files can one ordinary user action create?
- How many files can a heavy but expected user or provider history create?
- What bounds the file count over time: shard rotation, retention, compaction,
  cleanup, or a hard product limit?
- Can the same information fit in an existing shard, manifest, projection, or
  owner document?
- Does the verification prove the steady-state file count, not only the happy
  path bytes?

If the answer is "this may create many files, but checkpointing can handle it,"
the design is not complete. The checkpoint path is the reason this invariant
exists, not the place to hide unbounded write shapes.

## Preferred Shapes

Use these shapes first:

- one append-only JSONL shard for many small chronological facts
- one compact status JSON for latest-state operational facts
- one SQLite store for queryable rebuildable projections or explicitly owned
  durable operational state
- one owner directory with a small manifest and bounded artifacts
- one generated bundle or archive when the output is consumed as a unit

Avoid these shapes in routine hosted execution:

- one file per log line or telemetry event
- one file per mailbox row after the row already has durable hosted storage
- one file per provider sample, polling page, retry attempt, or cursor tick
- one sidecar file per token, chunk, small attachment part, or model event
- unbounded per-turn directories that are never compacted or pruned

## Relationship To Existing Contracts

This rule does not weaken canonical storage rules. Canonical vault truth still
belongs in the vault contract, and immutable raw evidence remains immutable when
the product needs it. The point is narrower: new runtime side effects, logs,
diagnostics, projections, generated files, and convenience artifacts must not
inflate the restored workspace into a large file tree that every hosted turn has
to walk, compress, encrypt, upload, download, decrypt, and extract.

## Write Family Lifecycle Decisions

This section records the explicit retention/compaction posture for write
families introduced after this contract froze. The 00-invariants rule
requires every new write family to document retention or compaction before
landing; record the chosen posture here so the decision is reviewable.

- `bank/assistant-preference-mutations.json`
  (`murph.assistant-preference-mutations.v1`) is one canonical companion
  document per vault. It contains only the fixed tone, voice, Humor, Push, and
  Detail applied-sequence fields, is included in hosted snapshots, and is
  rewritten atomically with affected preference values by the canonical owner.
  It never grows per turn, mailbox row, replay, or user action, so its steady
  state is exactly one bounded file with no rotation or compaction lifecycle.

- `raw/clinical/fhir/<connectionId>/<retrievalJobId>/` contains the immutable
  manifest, verbatim provider pages and downloaded attachments for a published
  import. The clinical manifest schema still bounds page size, page count and
  resources per batch. Hosted snapshots include these evidence files.
  Hosted SMART sync checks fresh pages against previously published evidence
  before writing. A fully verified repeat of a query slice adds zero raw files,
  receipt shards, enrichment jobs or extraction-cache entries. This includes
  a blocked job when fresh downloads, parent checks and cached proposals prove
  the same holds and none depends on another source's canonical fact. A
  completed job's match on such a fact is reused only on a daily-sync grant. A
  recovered download or changed hold can publish the slice.
  Clinical resources, including review-only entries, retain their revision,
  original numeric values and order in the comparison. A partial provider search
  can reuse the same evidence while reporting its fresh coverage error.
  Each connection and query slice has one replaceable locator file under
  `.runtime/operations/clinical-records/repeat-evidence/`, with at most one
  entry per previously published page ordinal. A missing locator, changed
  authority, material correction, new proof or outstanding enrichment uses
  ordinary immutable publication. A correction can publish the entire affected
  slice, including its verbatim pagination prefix. Historic evidence and receipts
  remain available to audit, exports and Apple overlap verification, except that
  a quiescent hosted pass may retire individual SMART raw files from earlier
  retrievals that no reader still uses and whose content a kept file on the
  same connection holds (a search page with no resources needs no holder).
  Readers are each record's current revision, a deleted source record included
  (the import's keep proof and parser holds read its page), receipts, repeat
  locators, active enrichment jobs and minimized documents. An earlier
  revision, or a withdrawn fact (a deleted record with a facet), keeps naming a
  copy it cited; validation accepts that copy as absent once its batch's
  `retired.json` lists it. A regenerated summary or note is
  held by a kept copy with the same content digest, the rule repeat checks use.
  An Epic summary is also held by a newer kept version of the same document
  whose content can be read: Epic renders every summary again with the chart as
  it is now, so only the newest version is kept, with any version a reader
  still names.
  A document copy a live record or fact names can also retire once a kept copy
  holds the same content; for rendered documents, `retired.json` records its
  content digest (`contentDigests`) so later syncs still prove an unchanged
  re-render without keeping the older copy. Dated `bounded-window` slices write
  no repeat locator and existing ones do not pin older batches. When no kept file holds an attachment, its
  newest copy stays and holds the older ones. Each connection's latest retrieval
  is kept whole. The pass runs again after any sync that stores a batch, when
  its rules change, and at least weekly. Each retired batch keeps its manifest
  and gains a `retired.json` listing the removed files; a later pass that
  retires more from it replaces that record, guarded by its exact bytes, with
  one listing both and preserving earlier content digests. Storage can grow with real changes
  and conservative fallbacks.
  Under `.runtime/operations/clinical-records/retrieval-resume/`, each connection
  replaces one terminal outcome so a redelivered run returns its original counts.
  During lookahead, encrypted snapshots carry a progress file and one file per
  staged page, including a pending page while its documents arrive. The v4
  checkpoint holds the first page and its downloads. Its staged file holds
  the manifest and its digest. Each later page keeps its body and downloads in the same file
  through verification. The progress file records the cursor and accepted
  document descriptors so a changed suffix can replay those exact bytes.
  The runner removes the staged files after saving the ordinary v4 cursor or
  terminal outcome. Only the latest outcome survives between syncs.

- `.runtime/operations/assistant/state/hosted-mailbox-inputs.sqlite` is the
  durable hosted mailbox metadata owner: actual acknowledgement IDs and private
  group context remain separate from sanitized input events and their blinded
  source IDs. Each accepted input adds a row, not a file. The store reuses the
  runtime SQLite migrations and assistant write lock, uses DELETE journaling,
  secure deletion and private file permissions, and closes each handle before
  checkpointing. Its one file is portable operational state, not a rebuildable
  projection. Runtime-residue maintenance removes rows only after their input
  events no longer survive; metadata has no independent retention window.
  Exact-ID legacy reads remain available for old `hosted-mailbox-input-items`
  files. Maintenance validates the legacy inventory, commits missing rows without
  overwriting current rows, validates the stored rows, and then removes legacy
  files. An interrupted migration leaves readable duplicates. Malformed or
  symlinked legacy entries block migration and pruning; a damaged database fails
  closed rather than falling back to obsolete metadata. Remove legacy support
  once all retained checkpoints and workspaces have drained those files. The
  SQLite-capable runner is the rollback floor after its first metadata write;
  an older runner must not reopen a converted workspace.

- `ledger/inbox-captures/YYYY/YYYY-MM.jsonl` is the sole committed inbox
  metadata owner. Current v2 writes can add attachment bytes but add no
  per-capture metadata file under `raw/inbox/**`. The bounded, dry-run-first
  legacy repair appends an equivalent v2 record and receipt-guard deletes the
  redundant v1 envelope; mismatches or active operations block the pass.

- `derived/inbox/<captureId>/attachments/<attachmentId>/attempts/<attempt>/result.json`
  is one rebuildable, versioned parser result consumed as a unit. One attempt
  creates one file rather than manifest, chunks, Markdown, plain-text, and
  tables sidecars. Legacy attempts compact only after exact semantic validation,
  in apply passes bounded to 100 attempts; malformed, conflicting, symlinked,
  incomplete, or unexpected entries are retained and counted.

- The repo-owned portable ZIP omits explicit directory entries and continues to
  exclude all `.runtime/**`, including rebuildable projections and flat
  assistant delivery residue under
  `.runtime/operations/assistant/generated-deliveries/<filename>`. That residue
  remains included in encrypted hosted checkpoints. This changes only download
  packaging, not live vault state or the separate hosted tar snapshot classifier.

- Hosted tar snapshots omit empty descendants of `raw/inbox` and `derived/inbox`,
  counting only files included in that archive. Both roots and all other
  previously included directory entries remain to preserve restore permissions.
  The [runtime-state contract](../../packages/runtime-state/README.md#contract)
  owns materialization and rollback compatibility; no live deletion is needed.

- One generated send may create one direct regular file with no sidecars in that
  exact runtime directory only when the same assistant turn establishes the
  delivery obligation and calls `send_vault_file`. Runtime adoption tightens
  parent directories to `0700` and the exact file to `0600`. Ref,
  filename/content type, size, and SHA-256 must match an awaiting-approval,
  pending, sending, retryable, or confirmation-pending outbox descriptor for the
  file to survive quiescent pre-checkpoint cleanup. Cleanup validates the
  complete direct inventory and outbox state before removing any terminal,
  changed, or orphaned regular file; an untrusted inventory, nested entry,
  unsafe name, symlink, special entry, or unreadable path retains everything.
  A current-user cancellation may compare-and-set an awaiting-approval
  generated delivery to terminal but never removes its bytes directly. The
  existing quiescent cleanup remains the sole deletion owner. Its generated-
  delivery pass remains best effort and fails closed on its own trust or
  inventory errors. Hosted checkpoint orchestration invokes that pass
  independently before unrelated pending-input compaction and broader assistant-
  residue maintenance, so failure in the later pass cannot prevent a successful
  generated-delivery pass from removing already-terminal bytes. The generated-
  delivery pass still applies the same complete-directory inventory,
  active-descriptor agreement, fingerprint, and unchanged-file checks to newly
  terminal residue. Canonical and user-owned vault files remain outside this
  cleanup authority.
  Steady state is therefore one staged file per exact active descriptor and zero
  terminal, changed, or unclaimed staged files.

- Files under the previously proposed `exports/assistant-deliveries/**` prefix
  remain ordinary checkpointed vault data and receive no deletion or
  path-specific portable-package authority. Existing global archive-file
  exclusions still apply there as they do everywhere else. The phase-one
  reader-compatible release is the rollback floor while any active/retained
  outbox or committed checkpoint can contain the runtime ref.

- `ledger/inbox-attachment-retention/YYYY/YYYY-MM.jsonl`
  (`murph.inbox-attachment-retention.v1` for media and v2 for promoted document
  duplicates) is append-only and monthly-sharded,
  with no compaction. Each record is a small tombstone (~200 bytes) describing
  the deleted raw inbox attachment path, sha256, purge time, reason, and
  retained parser derivative when applicable. Promoted document cleanup reuses
  this owner and the existing bounded pass: after 14 days it deletes only the
  duplicate `raw/inbox/**` bytes whose stable capture/attachment correlation,
  source hash, live import audit/event identity, canonical manifest, and
  canonical raw artifact all agree. The content-free correlation is written to
  the existing audit stream when default promotion succeeds; historical or
  override promotions without it stay fail-closed. Lazy restore materializes
  the source and canonical proof paths before the locked recheck; missing or
  damaged proof fails closed. Promoted documents
  use the existing media admission bounds, and all admitted receipts reuse one
  transient audit/event ledger snapshot per pass. No new sidecar, cursor, queue,
  index, or file family is introduced. A heavy user adding
  roughly ten attachments per day produces about 3,650 records per year, well under one megabyte
  (~730 KB/year). This puts the family firmly in the "accepted unbounded-tiny"
  bucket: the monthly shard count is also bounded by elapsed wall-clock
  months. Snapshot/restore cost remains negligible at the projected steady
  state, so no rotation or compaction seam is planned.

- `ledger/integration-ingests/YYYY/YYYY-MM.jsonl` is canonical monthly-sharded
  provider/import evidence. True idle-shutdown maintenance converts valid plain/gzip
  shards to `.jsonl.br` 16 days after their month closes, beyond the 14-day device
  reconcile reach. Current, recently closed and future months stay plain; an
  amendment to an archived month restores it to plain first. New hosted cold references
  wait 10 full days after month end, exceeding the routine 7-day lookback. Until
  then, closed shards stay inline in checkpoints and full exports. Eligible
  unambiguous Brotli months use the existing media-reference catalogue and may be
  absent locally after restore; already-cold months remain cold. A thawed month
  observes the same delay before returning with its new hash. No new sidecar,
  queue, or state owner is introduced: each local month has one representation.
  Readers and amendment planning repair encountered identical duplicates under
  the canonical lock; conflicting pairs fail closed and startup does not sweep
  archives. See [vault layout](01-vault-layout.md) for the complete representation
  and export contract.

- `derived/captures/generated-image-lookups.json`
  (`murph.capture-lookup.v1`) is a compact derived index for generated-image
  retry identity. It is included in hosted workspace snapshots because replay
  after restore must know whether a generated-image write already saved a
  capture or was later deleted. Every generated-image vault write adds at most
  one small map entry: an available tool-call identity remains stable for
  replay, while a write without one receives a unique retention-only identity.
  The generated-image owner materializes this shared file before every lookup
  read; hosted private generation requires the workspace runner's existing
  persistence boundary, so an existing lookup cannot be replaced as empty and
  the capture cannot commit without its deadline checkpoint.
  Retries of a stable identity update no file count and either reuse the saved
  capture or return the deleted outcome.
  The index is one file per workspace, not one sidecar per image. Lookup-backed
  generated-image capture events are immutable after creation except for a
  standard deleted revision, so each entry can store the original event shard
  and primary raw media ref without scanning the event ledger. Assistant-generated image bytes
  are retained for 14 days from the original capture `recordedAt`. Hosted idle
  maintenance lazily materializes the compact lookup and only due raw artifacts,
  then runs bounded core-owned per-capture canonical transactions. Each
  transaction receipt-checks the lookup, event, raw manifest, and image;
  replaces the image at its existing raw path with a small privacy tombstone;
  updates the manifest receipt; appends the standard deleted event revision when
  needed; and marks the lookup entry `retiredAt`. A damaged capture remains
  unchanged and receives a future retry while valid neighboring captures still
  retire. Keeping that compact lookup tombstone is intentional: replay of
  the original stable tool identity returns deleted and cannot regenerate or
  resurrect expired media. The map therefore remains one accepted-unbounded
  small owner document while the large generated payloads have bounded lifetime;
  the cleanup adds no scheduler, queue, sidecar, or persisted cursor. The
  generated-image rollout re-arms persisted snapshots once through the existing
  `inbox_media_retention` workspace wake and bounded cron so dormant workspaces
  do not require unrelated member activity. New generated-image writes merge
  their exact 14-day cutoff into that wake in the same canonical receipt
  checkpoint, preserving the earliest cutoff through shutdown. Retirement uses
  that boundary too: guarded raw text-replacement receipts carry the inspected
  preimage, and current receipt recovery resolves required media references before replay.

- `assistant-state/hosted-provider-cleanup.json`
  (`murph.hosted-provider-cleanup.v1`) is compact durable operational-continuity
  state included in hosted snapshots. It is the single owner of the queued
  provider-visible Linq message ids awaiting deletion and of the next cleanup
  wake. It is exactly one bounded file per workspace: queueing, deferral
  re-arms, and retry checkpoints overwrite the same document, and a successful
  drain deletes it. The id list is deduplicated and drains to empty on every
  successful cleanup pass, so steady state is zero or one small file regardless
  of message volume.

- `assistant-state/hosted-provider-cleanup-recovery.json`
  (`murph.hosted-provider-cleanup-recovery.v1`) is temporary migration state,
  bounded to one file per workspace. It marks that the one-shot legacy
  terminal-evidence recovery has completed so steady-state wakes never scan the
  evidence directory again. It is deleted together with the prescribed
  migration/recovery/bootstrap code in provider-cleanup.ts and the
  snapshot-bridge pruning guard once production vaults have all written the
  marker. The steady-state file bound for the provider-cleanup family is
  asserted by the provider-cleanup unit tests.

- `.runtime/operations/assistant/state/input-media.json` is one portable,
  rebuildable input-store index per workspace, independent of conversation or
  message count. It maps hashed conversation identities to input ids and media
  expiry bounds; it contains no message text or attachment paths. Missing or
  malformed state rebuilds from canonical input events under the existing
  runtime write lock. Media evidence updates publish a candidate superset
  before canonical evidence and prune expired entries; reads open only the
  current conversations' unexpired candidates and validate canonical evidence.
  The existing assistant `state` snapshot inclusion carries this file. A first
  lookup creates at most one file; subsequent turns reuse it. Deploy with
  `container_rollout=immediate` and drain old input-store writers before first
  publication. After publication, the index-aware runner is the rollback floor;
  an older writer would not maintain its candidate set.

- `.runtime/operations/assistant/cron/runs/cron_device_activity_*.jsonl`
  remains subject to existing generic cron history retention (200 records,
  90 days) and response redaction. The proposed fourteen-day whole-file policy
  is deferred: a disabled device job with old settled rows and no pending or
  running state can still be manually claimed and append another run under the
  same id. Occurrence-specific ids and atomic job-store replacement do not
  prevent a claim after an unlocked eligibility read. Existing maintenance
  continues without a cron lock, with its unchanged cadence and cancellation
  behavior. No device-specific deletion or generic-limit exemption ships.
  The writer counterexample and session assessment are recorded in
  `agent-docs/exec-plans/completed/2026-11-06-retire-settled-device-cron.md`.

- `.runtime/operations/assistant/sessions/*.json` and `transcripts/*.jsonl`
  retain their current lifecycle: native resumes expire under their existing
  policy and transcript content is bounded/redacted, but whole sessions are
  not age-deleted. The approved narrow candidate (0–1 turns, idle at least
  90 days, no resume, no references) is deferred: runtime maintenance's lock
  does not fence cron pin publication or canonical automation reference writes.
  An unreferenced scan followed by deletion can race a new reference. A future
  bounded implementation must first prove reference publication/deletion
  serialization, pending-input and private-completion protection, and coupled
  session/transcript/routing cleanup. Receipts and terminal evidence retaining
  ids are not themselves a safety proof. The reader assessment is recorded in
  `agent-docs/exec-plans/completed/2026-11-06-retire-settled-device-cron.md`.

- `.runtime/operations/assistant/state/session-routing.sqlite` is one portable,
  rebuildable projection per workspace. It stores hashed exact alias and
  conversation-key routes plus at most 50 recent-session timestamps, while
  durable assistant session files remain canonical session state. A complete
  valid legacy aggregate converts directly so its effective route winners
  survive duplicate durable claims; missing, malformed, or incomplete routing
  state recovers from durable sessions. Route cardinality grows rows, not
  workspace files. Rebuilds populate a temporary database and publish it with
  one atomic rename; ordinary mutations share one SQLite transaction under the
  existing assistant runtime write lock. The store uses `DELETE`
  journaling and closes each handle before hosted checkpointing, so its steady
  state is one database file with no WAL/SHM family. The legacy aggregate
  `assistant/indexes.json` is one-way input for a workspace that has not yet
  published the SQLite projection and is deleted only after migration
  publishes. That first publication establishes the projection-capable runner
  as the hard rollback floor; a pre-projection runtime must not reopen the
  workspace.

- `.runtime/operations/assistant/state/outbox-dedupe.sqlite` is one portable,
  rebuildable projection per workspace. It maps hashed exact dedupe and
  transport-idempotency keys plus hashed foreground route, provider-message,
  and private-completion tags to durable outbox intent ids. It retains normalized
  media only for the legacy media-sensitive key migration; the intent JSON files
  remain canonical delivery state. Auto-reply history canonical-validates at
  most 100 projected candidates, prioritizing route-scoped exact
  provider-message anchors before filling the remaining optional context window
  with newest route history. Legacy media and
  private-completion verification each retain their fixed 100-candidate
  fail-closed bound.
  Route cardinality grows rows, not workspace files. A missing or positively
  corrupt projection is rebuilt from canonical intents and published atomically.
  Interrupted rebuilds reuse and remove one excluded
  `state/.tmp/outbox-dedupe.sqlite.rebuild` slot instead of accumulating files.
  Ordinary creates and lifecycle transitions update it under the existing
  assistant runtime write lock, while canonical validation removes stale routes
  after quarantine or pruning. The store uses
  `DELETE` journaling and closes every handle before hosted checkpointing, so
  the steady state is one database file with no WAL/SHM family. Its first
  publication shares the projection-capable runner rollback floor described in
  the hosted runtime protocol; a pre-projection runtime must not reopen that
  workspace.

- `.runtime/operations/assistant/hosted-pending-image-completion-hint.json`
  (`murph.hosted-pending-assistant-image-completion-hint.v1`) is one
  fixed-size, portable, rebuildable projection per workspace. The growing
  `hosted-pending-inputs.json` v2 index remains canonical; ordinary foreground
  turns read only this boolean hint and consult the complete index only when
  image-completion recovery may be required. A missing hint is rebuilt once
  from the canonical index. The existing pending-index writer publishes a
  positive hint before canonical state and clears it only after canonical state,
  so an interrupted write can leave a safe false positive but not a false
  negative. Repeated pending inputs overwrite the same two documents and do not
  grow workspace file count.
- `bank/habitat/*.md` (`murph.frontmatter.habitat.v1`) is canonical product
  truth included in hosted workspace snapshots. It stores one optional Markdown
  document per versioned habitat catalog aspect, and a habitat save creates at
  most one aspect file before later saves overwrite that same document. File
  count is bounded by the catalog rather than user actions, messages, retries,
  or provider history. No separate retention or compaction is planned while the
  aspect catalog is additive; any future catalog deprecation must define the
  delete/archive posture in the same change.
- `.runtime/operations/clinical-records/repeat-evidence/*.json`,
  `enrichment/<jobId>.json`, and `enrichment/extraction-v4/<hash>/*.json` are
  disposable runtime lookup and extraction-cache state included in hosted
  workspace snapshots. The standing quiescent clinical retirement pass (`v8+`)
  prunes dead dated `bounded-window` repeat-evidence entries (unlinking empty
  locator files), terminal enrichment job files whose root batch has a valid
  manifest-bound `retired.json` and is referenced by neither `pending.json`,
  pending hosted enrichment mailbox wakes, nor surviving repeat evidence, and
  unreachable `extraction-v4` cache directories once enrichment is quiescent
  (preserving all live, repeat-evidence, Apple Health, minimized, multi-page
  text-window, structured-source, and live-event-cited keys, respecting pass
  deadlines, and failing closed on symlinks or unreadable
  runtime/manifest/ledger/mailbox state). This bounds steady-state clinical runtime file count to active and
  retained batches rather than growing with historical daily syncs.

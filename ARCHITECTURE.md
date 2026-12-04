# Murph Architecture

Last verified: 2026-08-31

## Accepted-Message Targeting

Terminal Linq send recovery extends the Web-owned `HostedLinqDeliveryMessage`
receipt owner with one attempt timestamp and a blinded original identity.
It reuses current route/access and egress policy, retrieves the original
provider message transiently, and resends only that failed message. It creates
no assistant turn, outbox owner, scheduler, or durable message-body copy.
Receipt ingestion and acceptance serialize on transient, hashed message locks
before delivery mutations, so their transactions cannot miss each other's
committed identity. Legacy receipts recheck promoted child ownership under the
parent lock. Existing Web diagnostics explain recovery decisions without
retaining provider content.
`agent-docs/RELIABILITY.md` specifies the supported content, ordering, limits,
and conservative behavior after an ambiguous retry.

The existing `@murphai/hosted-execution/routes` contract owns parsing the
complete Linq delivery route at Web, Worker, and runtime boundaries. It binds
target, directness, and nullable sender/recipient coordinates together; consumers
use the normalized route without re-parsing. Live route revalidation and the
provider dispatch claim remain separate Web-owned checks.

Exact-message replies and reactions share one accepted-message targeting
primitive. The model sees only an existing `AssistantInputEvent.inputId` as a
`Message ref` beside eligible accepted Linq iMessage input or Telegram input
with a valid numeric provider message target. Linq SMS, RCS, and unknown
service types expose no ref. One resolver binds that ref to the current
delivery-context ordinal, reloads the stored event, rechecks route,
conversation, audience, group-actor, provider-target, and action-specific
capability authority, and returns only the accepted input id. Provider message
ids stay inside the local delivery boundary. The current thread-kind binding,
not the one-off explicit-target override, is the provider-thread authority for
that recheck. Both targeting tools are
invocation-scoped root tools: the resident App Server may expose them to the
active root turn, but descendant or foreign resident threads fail before the
accepted-message resolver runs.

Native replies may select any input admitted in the active turn through the
exact tool or response ordinal, including earlier live-steering segments.
Reactions remain segment-only. Native selection and pre-delivery revalidation
use the same bounded prefix; invalid ordinals, including request-relative
ordinals before group reconsideration rebasing, fail closed. Admission and
checkpointing still precede target authority, and no-reply accounting is
unchanged.

`murph.select_reply_target` annotates a normal response segment;
`murph.react_to_message` keeps the existing reaction effect and outbox
operation. The delivery owner re-resolves the selected input immediately before
each effect. Native replies clone the response ordinal's reply context and
overlay only the canonical message target, without replacing the route or
audience or mutating shared input. Every `---` bubble from one response segment
inherits the same selected target.

Intentional replies persist a true-only `nativeReplyRequested` marker on each
normal message intent. The marker participates in strict parsing, persistence,
fingerprints, equality, and dedupe. It distinguishes an explicit native reply
from the contextual `replyToMessageId` already carried by automatic Linq
replies, so unmarked automatic model replies remain flat. Existing explicit or
manual low-level provider reply calls keep their prior behavior. This adds no
provider-id map, database projection, service, API, queue, or feature flag. The
full contract lives in `agent-docs/product-specs/shared-message-targeting.md`.

## Hosted Group Self-Awareness

`apps/web` owns hosted groups, memberships, join policies, vault-share grants,
and the one nullable encrypted projection snapshot column on each existing
`HostedVaultShare` row. A personal hosted runtime may read its
callback-authenticated member's current memberships through the signed group
tool control route. That membership read derives only the member's own group
labels, role, requested and active self-granted scopes, and an authorized
first-party permission URL; it does not expose another member's identity or
sharing state or persist a copy in the workspace. Private self-leave atomically
removes the non-owner membership and its shares under Web ownership. It does
not append a runtime cleanup wake. Other permission mutations remain on the
authenticated group join page or route-bound group-chat offer flow.
After a successful personal checkpoint, the runtime offers complete replacement
snapshots before a complete device-sync-only maintenance prefix may resume;
the dedicated system-mailbox lane likewise offers before acknowledging imported
dirty state. Conversation work releases the wait while the offer continues. Group reads query the
current Web-owned snapshot on demand, so publication adds no per-group wake,
cache invalidation, fanout, or second projection owner.

Dated group wearable updates can request a bounded freshness check through that
same reader. Web queues ordinary personal sync wakes only for eligible members
with missing consented dates; runtime briefly rereads the current shared
snapshots. This adds no alternate health store or provider-to-group data path.
The check timestamp describes shared visibility, never proof of a watch upload.

A group participant's explicit dated daily-metric report uses that same owner
split. The model submits the exact accepted-message ref, never a member id. Web
reopens the accepted group input, resolves its current canonical sender, and
appends one deterministic encrypted mailbox wake to that sender's personal
runtime. The runtime stores a canonical `manual` daily observation beside, not
over, wearable evidence and reuses the system-mailbox post-checkpoint projection
opportunity to replace any already-granted group snapshots. There is no Web
health-value table, override row, correction join, or projection-specific queue.
The runtime resolves active Web-owned scopes and restores the committed checkpoint
into a private scratch read view through the existing snapshot port. A dedicated
worker thread captures selected records from that view, keeping synchronous vault
queries off the conversation event loop. It never reads the mutable live vault.
A conversation wake releases the foreground wait without canceling the projection;
scope lookup, capture, and delivery continue under one invocation-owned promise.
For compatible ordinary refreshes, Web reports the common published source
workspace version for a returned generation only when every active destination
is materialized at that same version. The runtime compares the freshly captured
scope with its own portable publication state under
`.runtime/operations/assistant/**` and skips the delivery request only when
that source version, generation token, and content digest still match. Null
first materializations, mixed destination versions, missing local state, and
grant generation changes still publish.
There is at most one projection at a time. Shutdown and exact host abort stop
new work, terminate the owned capture thread, and drain any active delivery.
The scratch view is removed only after its reader exits. Web
owns a finite effect deadline for that current scope, stops admitting destination
replacements on deadline or request cancellation, and bounds the final database
transaction by the remaining deadline. Runtime creates that one absolute
effect deadline and carries it unchanged through the proxy to Web. Transport
timeouts add a fixed settlement margin. Only a proxy response marked after an
actual Web response can prove terminal settlement; an unmarked proxy response
or transport failure retains the invocation owner until the absolute settlement
boundary. A marked actual-Web failure received before the effect deadline is
terminal for that scope only when Web has proved the failure is the absence of
one destination member's ingress-root envelope. The same sequential owner then
records the attempt as failed and offers later independent scopes. Unknown
crypto/provider, access-query, database, transaction, deadline, transport, and
owner-ending failures stop the undispatched suffix.
Finalization drains that owner
before release or retry, so projection work never overlaps a successor
invocation. Every captured offer names
the committed personal-workspace version that produced those bytes. Web
serializes only the final replacement against that existing workspace row; an
older in-flight offer becomes a no-op after a newer checkpoint instead of
overwriting the newer group snapshot. One opportunity has at most one active
request. One destination's explicitly typed missing-root failure does not starve
healthy scopes behind it; the aggregate failure retains the durable retry.
Unclassified or shared-infrastructure failure, exact host
abort, shutdown, deadline exhaustion, or ambiguous transport instead drains only
the active request before leaving the undispatched suffix to the existing continuation.
Projection
failure retains the existing dirty or recording obligation and its bounded
continuation rather than creating a projection-specific queue or watermark.
After an authenticated group join or sharing save, the page reuses the
dashboard auth owner's first-checkout decision: a member who still requires
checkout continues directly to `/join`, while an accessible member retains the
existing chat-channel or Home return. The group feature adds no onboarding or
billing state owner.

`murph.group_data action="read_shared"` is the only ordinary hosted assistant path for group
standings, shared facts, and diagnostics. Its runtime adapter is synchronous and
performs no I/O when constructed. This path adds no pre-model roster, grant,
snapshot, device, projection, configuration, or attribution read; existing
accepted-input and route-binding work is unchanged. Web is contacted only after
the model invokes the tool.

Assistant-engine advertises six focused group family names:
`murph.group_consult`, `murph.group_data`, `murph.group_membership`,
`murph.group_usage`, `murph.group_chat`, and `murph.group_email`. Each is a
strict action subset derived from the canonical `murph.group` argument parser
and normalizes into the same existing group request/executor path. The legacy
full `murph.group` name remains parser-compatible for rollback but is absent
from ordinary discovery. Detached or scheduled contexts with only shared-read
authority still receive their existing narrow `murph.group` descriptor, so the
catalog split does not widen those contexts or create another executor.

Strict dynamic-tool parsing returns the complete Zod issue list to the same
originating model call so it can repair unknown fields, invalid actions, and
cross-field failures without guessing at a product or permission limitation.
That complete reason is held only in an invocation-local weak association with
the existing validation digest. Runtime-issue persistence and JSON serialization
retain only the bounded value-free digest; a reconstructed digest therefore
uses the older bounded repair hints rather than recovering model-only detail.

`murph.group_chat action="read_chat_name"` is the on-demand provider-title primitive.
Web resolves the signed callback member's single encrypted thread-container
route only after the model invokes it, then performs one bounded Linq chat read
or Telegram `getChat` read. The model supplies no provider thread id. Linq's
synthetic comma-joined handle label is returned as no name rather than exposing
phone or email handles. The result contains only bounded untrusted display text
with `ok`, `none`, or `unavailable` status; it grants no authority and creates
no cache, retry, reconciliation, wake field, or new state owner. New-group setup
may pass the exact immediately preceding `ok` result into the model-facing
`offer_access` action.

`offer_access` is a semantic facade over the existing Web-owned access
operations, not a new service or state owner. Assistant-engine maps the model's
exact display name and projection scopes to the trusted runtime. The runtime
selects `post_join_offer` only for an exact interactive iMessage route and uses
`create_join_link` for SMS, Telegram, explicit standalone-link requests, and
scheduled group routes whose durable Linq binding lacks a service subtype. The
model receives normalized `native` or `link` presentation semantics plus only
the canonical presentation time needed for the bounded challenge recency rule;
Web continues to own group creation, consent copy, dedupe, join URLs, and
grants. A newly posted native offer remains native. When a covering active offer
suppresses another provider message, the semantic facade returns its
first-party URL as a freshly visible link instead of claiming a new card was
sent. Missing additive rollout evidence is handled but never recency-eligible.
An explicit native offer is suppressed only by a covering active offer, never
by the scopes already granted by current members, because access may be
intended for a provider-room participant who has not joined the hosted group
yet. A room's explicit request to enable a permission or repost its native
offer supplies the current accepted Message ref. Assistant Engine verifies it
against current group input, and Web incorporates that identity and the exact
requested scopes into provider idempotency. Explicit scopes create a fresh
immutable consent message even when an earlier offer disclosed different scopes;
omitting scopes reuses the locked current join policy. Native offers add their
scopes to the requested policy without changing grants or retiring unrelated
offers. Replay converges on one provider message; a later request can post one
replacement. Only same-scope older offers are retired after the replacement is
durably bound, so a failed send preserves the existing recovery path. Explicit
join-link policy replacement retains its separate generation fence.
An existing member's accepted Linq reaction also queues one exact-text group
confirmation in the grant transaction. Its membership-and-offer key deduplicates
replays; the normal notification consumer owns delivery and route revalidation.
This confirms permission, not health-data availability, and leaves first-join
private confirmations unchanged.

Challenge kickoff and later interactive identity repair stay inside that same
model-triggered `read_shared` request. At request time, the runtime adds only
the bounded, route-authorized current-turn iMessage or SMS sender handles
already visible in the prompt. Web matches those handles against verified phone and email blind
indexes selected by the existing group query. A handle appears only in the
matching member's bounded `currentTurnHandles` array and only when it resolves
to exactly one current membership; the same row carries the group-scoped
`participantId`. The model may bind a challenge participant only when an exact
current `Sender:` handle appears in one row. Scheduled and detached reads carry
no handles. Those handles are never persisted as membership or shared-data
authority, and this adds no pre-model roster work, standalone Web query,
decrypted contact roster, or compatibility branch. The legacy `read_current`
wire is unchanged, and assistant-engine still removes the global member id and
legacy roster handle before any group summary reaches the model.

Optional private follow-ups reuse canonical one-shot automations and the existing
scheduler/wake path. `murph.automation.attach_follow_up` attaches a finite delay
and instructions to the current outgoing message; required outbox terminal
confirmation registers the child only after dispatch. The canonical source
intent reference makes replay idempotent, including after archival. Registration
admits at most two unexpired children per private conversation. A parent
reference lets ordinary parent edits retire children; scheduler-only one-shot
consumption preserves its delivered occurrence's child.

Foreground turns receive at most two pending records and can resolve or defer
them through ordinary versioned automation operations. Unrelated messages do
not cancel a specific matter. Due follow-ups use a fresh read-only contextual
turn, current committed history, and protected source dispatch evidence to
send or skip once. They cannot attach another follow-up. An existing input
cursor captured before evaluation is checked again before the first transport
attempt; new input retires only the unsent candidate and uses normal cron retry
to reconsider. Provider-entered attempts retain ordinary ambiguity handling.
The cursor is vault-wide, so unrelated accepted input can conservatively cause
reconsideration. Expiry, archival, delivery reconciliation, and retention remain
with their existing owners; no new scheduler, table, or lifecycle store exists.

Immutable hosted memory consolidation remains an isolated one-shot automation.
Only its exact built-in id receives `murph.member_memory`; the host executes
that narrow state tool through canonical core memory operations. The turn uses
the shared restricted maintenance configuration and needs no separate
permission profile or filesystem mutation path; native controls are not an
additional memory owner, and the host suppresses their effects in this lane.
The evidence owner distinguishes a successfully empty bounded conversation
window from collection failures. An empty member-memory window skips before provider admission only when
canonical memory also has no records. Existing memory remains eligible for
faithful compaction; failed reads retain
the ordinary maintenance tool path. Failed conversation collection explicitly
forbids memory mutations because newer corrections may be missing. An empty group window skips only when its room-model page
is also genuinely missing; existing pages remain eligible for cleanup, and
unavailable evidence or pages keep the ordinary maintenance path. The rolling
evidence window remains intact so corrections and late committed events are
not hidden behind a last-run timestamp.

Private turns read canonical memory once alongside the existing navigation
snapshot. The bounded memory view has an 8 KiB total ceiling and section byte
reservations weighted toward Preferences and Instructions. Unused reservations
are shared across sections within the same total ceiling. It includes whole
records in newest-first order without a three-record or 200-byte cutoff. Each
section remains a newest-first prefix; spare space never exposes older facts
behind an omitted correction. Current user input and canonical reads win;
remembered preferences never authorize effects. Relevant saved response formats
apply to the answer itself; the one-next-step default limits optional follow-ups.
Group and maintenance turns do
not receive this private view.

The existing managed memory seed reconciles its instructions on runtime startup
for active records, retaining the Mon/Wed/Fri 03:00 local schedule. Paused records
stay untouched until resumed. Maintenance may shorten an existing non-health
record in place without changing meaning; explicit conditions, exceptions,
negation, dates, and uncertainty remain intact. New facts and changed preferences
need conversation evidence. Explicit ongoing ways of helping belong in
Instructions, without inferring permanent preferences from one-off requests.
Explicit dates and temporary scope remain intact: elapsed time affects relevance,
not permission to erase memory. Only clear user evidence can initiate factual
replacement or forgetting. Mixed durable facts, unanchored dates, goal deadlines,
silence, and age never justify deletion. Overlapping evidence must not resurrect
withdrawn facts. Every shown record receives at most one version-checked mutation per pass;
already concise records remain unchanged. This policy uses the existing memory
format and tool, with no schema migration or second profile store.

The morning Journal connected-context automation writes canonical Journal plans.
Before inference, the engine prepares Gmail, Outlook and visible calendar
metadata on a pinned read lane, within one 60-second deadline and 40 requests.
Canonical authority, delivery, managed-owner and occurrence-expiry gates run
before acquisition; an expired occurrence cannot consume its first backfill.
Mail query tiers are greedily packed once into stable batches of at most 1,800
characters, including date bounds and exclusions. Each batch gets two pages of
25 results per partition; merged message IDs are ordered newest first, and any
batch cap or exhausted shared request budget produces incomplete coverage.
Web returns mail search results as metadata only. Gmail asks for no payload,
and Outlook search hits, which have no field selector, keep only the subject,
sender, received time and preview, so a busy mailbox fits the read cap.
It reconciles `activeAccounts` after acquisition from a complete inventory:
retain previously active accounts that are still listed, add new Gmail/Outlook
accounts only after complete or partial mail acquisition (calendar-only accounts
use their calendar result), and remove disconnected accounts. Malformed account
entries leave valid neighbors readable but mark inventory partial and suppress
account reconciliation for that run.
A failed initial read therefore retries the 90-day backfill. Reconciliation uses guarded
Knowledge writes that preserve controls and source mappings. Malformed provider
items are skipped with partial coverage; malformed Sources entries do not
discard successful reads. Reconciliation or alias lookup failure retains the
prepared candidates and reports an aggregate issue. Controls are re-read before
the digest: unreadable controls or global opt-out clear candidates and fail account
coverage with `controls_changed`; scoped opt-outs remove affected candidates and
locators. The digest carries current controls. An initial global opt-out
prevents even account listing. Explicit cancellation tombstones may omit event
times in both windows and exact reads; missing times on other events are malformed.
Non-owned calendar events require the member's
participation; provider calendar-owner flags alone do not establish it.
The fenced, untrusted digest is at most 48 KiB and carries coverage and read
times. Overflow removes the lowest-priority item from the candidate kind using
more bytes, retaining a share of both mail and calendar evidence. Failed or
capped coverage cannot establish absence. The prepared turn
has no generic connected-app tools; `murph.journal_source_read` confirms exact
eligible calendar sources or opens only mail matched during this run, with
current opt-out checks and at most 20 reads. Existing plan identities are
preserved through exact aliases. There is no seen-state, diff gate or fallback
provider browse. Reminder review continues when acquisition fails.
Connected plans alone do not authorize attendance or logistics check-ins. New
follow-ups require an explicit member request or a concrete health purpose;
scheduled execution applies this rule to legacy instructions too. Morning
reconciliation archives proven automatic logistics-only checks, preserving
explicit requests, useful health support, and uncertain cases. No new state or
scheduler is introduced.
It also reviews existing private reminders against current permitted canonical
context, even without new connected plans. Existing version-checked automation
patches repair supported instruction, timing, reference, and lifecycle mistakes;
explicit clock-time choices, delivery audiences, and domain ownership remain
intact. Event-relative reminders follow verified event changes; exact completed
or canceled one-offs and verified duplicates can be archived. Correct reminders
and recurring habits are preserved, including on retries. Source opt-outs still
apply, and uncertain context does not authorize a mutation.
The review reads the paginated automation instruction inventory once, following
every cursor. Its `--exclude-maintenance` filter derives immutable IDs from the
existing static managed seed registry and excludes those built-in routine jobs
before counting or pagination. Ordinary, paused, clinical, and plan-support
reminders remain eligible; editable titles and tags cannot establish exclusion. Each page holds at most 20 records and 48 KiB of data JSON in
immutable-id order. Oversized instructions are explicitly incomplete and require
an exact read before judgment. Complete unchanged records need no individual
inspection; mutation candidates retain an exact read and version check. Ordinary
compact listings keep their existing projection and ordering.
Scheduled outdoor reminders independently resolve current member location and
canonical travel, including recent segments after arrival leaves the upcoming
projection. Plans remain conditional evidence. Lodging destinations require
explicit source geography; property names and scenic amenities cannot establish a city. Capture
reads the exact confirmation when a snippet is insufficient, preserves confirmed
bookings with unknown destinations, and repairs unsupported imported geography
through the same revision-checked event owner while preserving member corrections.
No separate reconciliation store, location store, or scheduler is introduced.
Each canonical Journal plan note owns end time, planned/tentative/canceled state, verification
time, category, and optional connected account; existing event fields own start,
timezone, title, source identity, revision, and detailed logistics. Typed note
creation accepts the event timezone. A repeated source identity recovers the
existing plan without overwriting it or recreating a tombstone.
Typed event edits accept sparse plan fields and the caller's expected revision.
Creation hashes source keys over the canonical identity limit without truncation.

The existing context snapshot builds a deterministic bounded projection; the
model does not maintain a second factual page. Event and connected-source ledger
write receipts mark `journal_plans` dirty, including after restore/replay. Dirty
or unavailable plan context contributes retrieval guidance until rebuilt, while
other current-state sections remain usable. The existing ledger's normalized
negative controls and active accounts filter automatic plans during projection.
Unrecognized policy suppresses automatic context until the ledger is normalized.
The same ledger places its compact JSON controls on the first body line and
source mappings below it, so bounded policy reads do not depend on history size.
An assistant-initiated disconnect removes the returned exact account from
that ledger through the canonical Knowledge writer; its receipt invalidates the
snapshot. Companion removal revokes the provider account. Its saved plans can
remain in upcoming context until Morning Journal reconciles a complete inventory.
Canonical timing tags remain in projected navigation, including when
details are omitted.

Private conversations and ordinary scheduled turns read this snapshot, expire
plans at read time, label stale verification, and prioritize navigation before
optional details within 8 KiB. Exact Journal reads retain full logistics. Snapshot
source scans happen in background, with preemption and fixed work/output bounds;
no new foreground file, provider, database, or graph read is added. Group,
maintenance, and detached-system scopes retain their private-context isolation.
The fourteen-day discovery window does not delete known plans outside it. Failed
provider reads preserve old verification. Plans never prove occurrence or arrival
and grant no effect authority. Managed reconciliation archives the afternoon id,
preserving independent follow-ups. Active connections are eligible silently,
without connection-age or notice gates; explicit opt-outs remain controlling.
The detailed contract is owned by `agent-docs/product-specs/journal.md`.

The canonical cron lifecycle admits the morning Journal pass even without a
ledger or connected accounts: existing reminders may need repairs from
member-supplied canonical context. The skill checks saved opt-outs before any
connected-app call and owns source eligibility. The account inventory owner
rejects malformed pages instead of presenting them as empty.
Hosted foreground operations and route-authorized scheduled notifications bind
the same automation tool through one execution-context factory. Cron supplies its
verified delivery route before actual turn planning; the shared context has no
ambient mutation tool. The canonical tool still owns version checks, route
preservation, and readback. No per-job mutation allowlist or parallel repair API.
Hosted scheduled turns start on Flex. Sol and Astra selections use GPT-6.1 Sol
for Flex attempts. Terra and Luna selections use GPT-6.1 Terra. Flex uses the
image's dedicated two-model catalog and charges usage to the execution model.
Foreground turns and Standard retries use the original product selection.
Managed Journal, weekly digest/insight/
research and monthly coaching occurrences eligible for the six-hour recovery
window use Flex for the first five attempts, then Standard from attempt six.
Ordinary reminders and managed schedules without that extended window use
Standard after the first failed attempt. Private memory/room-model maintenance
retains Flex on all retries. The provider boundary validates model and catalog support
before selecting Flex; existing bounded failure backoff remains controlling.
Structured Codex overload and Flex-unavailable errors are retryable provider
failures, not transport loss. Foreground recovery retains those inputs through
the existing five-minute capacity retry; quota limits and permanent errors keep
their separate policies.
Personal managed OpenAI conversation turns request native Priority processing
for the first 24 elapsed hours after `HostedMember.createdAt`. The existing
member configuration query projects a derived expiry through the optional
workspace-read field into the runtime-owned environment; member and producer
environment overrides cannot supply it. Each provider attempt checks the expiry,
provider and model catalog, so warm conversations return to Standard at the
boundary. Group-container identities, custom providers, scheduled turns and
explicit Flex requests retain their existing policy. The native per-turn tier
reset prevents a previous Priority selection sticking to later Standard turns.
This boost, including the Linq instant first reply and Priority child usage,
uses Standard member allowance pricing: Murph absorbs the provider premium.
No new database query, persisted grant, timer or provider retry is introduced.
The Worker carries the optional expiry alongside the
prefetched workspace in the typed invocation request; restore preserves it
without another Web read, including when the prefetched workspace is null.

The five managed automations without a user-promised delivery minute (morning
Journal context, weekly health digest, weekly health insight, weekly research
scout and monthly improvement coach) retain their extended recovery window
when falling back to Standard. Recurring
daily-local or cron schedules whose next occurrence is at least six hours away
keep a six-hour freshness window. Other identities, one-shots, more frequent
schedules, active-until, route, consent, and duplicate checks retain their
existing rules.

Personal Patterns is retired. Its fixed managed automation identity is archived
through the existing managed-automation retirement path before cron execution.
The report, vocabulary reader, page, companion endpoint, and CLI command are
removed. Existing canonical records and derived Knowledge pages are retained as
historical member data. Journal owns its deterministic activity labels and no
longer reads a Patterns vocabulary or report.

Read-only hosted automation inspection also projects execution evidence from
that automation's existing runtime state, its ten newest retained cron runs,
and at most one exact outstanding outbox intent. It exposes phase, retry timing,
bounded sanitized failure detail and delivery status without prompts, responses,
recipient identities or a new history store. A consumed or failed occurrence is
not delivery confirmation; inspection never retries or recreates it.

Reminder availability uses no
model turn or separate automation: the existing hosted background automation
pass deterministically scans active private automations that explicitly store
`skip-when-busy`, `calendar-only`, and one exact Google Calendar or Outlook
account binding; exact-time automations are ineligible. When the stored snapshot
is missing or reaches its 23-hour refresh deadline,
host code derives the exact account and current seven-day provider request
through the calendar read adapter shared with Journal preparation,
caps the result, reduces it to normalized busy timestamps, rereads the
automation, and performs a version-fenced suffix replacement. Complete empty
reads persist an empty snapshot so the same canonical `generatedAt` field also
bounds refresh cadence. The pass returns the earliest next refresh deadline to
the existing workspace checkpoint and Temporal timer owner, leaving one hour of
headroom before delivery rejects 24-hour-old evidence without adding another
scheduler or state owner. Foreground conversation admission aborts an in-flight
calendar read through the existing background-maintenance signal; runtime
shutdown remains the fallback cancellation signal. Ordinary
user-authored saves and instruction patches strip the engine-owned suffix.
Changing a reminder to an exact-time schedule atomically replaces
`skip-when-busy` with `fixed` and removes its source, account, and snapshot.
Scheduled delivery ignores it unless current policy/source/account
authorization remains exact and the snapshot is canonical, unexpired, and
covers a non-exact-time occurrence scheduled within 24 hours of generation. The
snapshot is host-only derived data and is stripped from the instruction prompt
before any model-backed notification turn. That snapshot is
a short derived-data lease: disconnect or provider revocation stops future
refreshes but does not synchronously cancel already-derived busy timestamps.
Policy removal or account replacement invalidates the lease immediately;
provider failure, incomplete pagination, malformed or older evidence, and
concurrent edits send normally. Raw calendar content never reaches a model,
memory, automation instructions, or logs, and normalized busy timestamps never
reach a model prompt.

Each synthetic hosted group runtime may additionally keep one assistant-authored
`group-room-model` derived knowledge page. A twice-weekly managed automation
installed only on authenticated non-direct Linq/iMessage or Telegram routes
reuses the existing isolated, exact-skip background-maintenance lane and a
bounded seven-day tail of committed transcripts from those same authenticated
group-chat channels. It fully rewrites the one page only when the evidence
materially improves a compact list of room canon, likely person-specific comedy
preferences, successful Murph formats, retired material, and open callbacks.
Silent consolidation targets a compact 2-6 KiB guide and treats 20 KiB as a
generous soft ceiling, never a write gate. When the page exceeds that ceiling,
is materially bloated with duplicate or stale detail, or approaches the
defensive 64 KiB serialized-page limit, the next evidence-supported rewrite
merges duplicates, summarizes old examples into durable patterns, and prunes
stale or completed detail while preserving explicit setup, current boundaries,
unresolved loops, and high-confidence room or participant patterns.
One dedicated owner reads, replaces, or deletes the fixed page. Generic
knowledge show, list, search, append, upsert, and generated index surfaces
exclude it. Every mutation passes the digest returned by the immediately prior
show and compares that digest under the same fixed-page lock, so a concurrent
rewrite cannot be lost. There is no separate authored-body byte cap. Replacement
validates the complete serialized fixed page against the defensive 64 KiB raw
file ceiling before writing. Ordinary prompts render the complete accepted page
without revalidating it against a wrapper-dependent byte ceiling. Raw `Sender:`
handles remain transient evidence attribution and cannot be persisted in the
page.

Ordinary authenticated hosted group-chat turns read that fixed page directly
from the same group vault and append a bounded rendering to dynamic turn
context. An explicit current-room remember, correction, retirement, or forget
request may fully rewrite the page only through a dynamic tool admitted for
current accepted input on that authenticated route. Group email neither receives
the page nor contributes maintenance evidence, and its spoofable sender cannot
receive the mutation tool. Silent consolidation receives that same dynamic tool
only from the immutable managed-automation id, runs in a fresh one-shot Codex
thread with workspace access denied and network disabled, and has no generic
knowledge or shell write surface.
Ordinary prompt reads fail open by withholding every unusable page body and
injecting only a compact trusted status for missing, inactive, or unavailable
state. Mutation reads still distinguish a genuinely missing page from malformed,
unreadable, or wrong-type fixed-slug state; conflicts stop both explicit and
scheduled replacement. The rendering remains quoted as fallible data. The
resident group-context principle uses the smallest relevant safe set, combines
several details only when shared history is essential, and applies room context
whenever it materially improves the current result without forcing callbacks or
roll calls. Current messages, explicit corrections, safety rules, authoritative
tool results, and explicit canonical room style settings always outrank it.
This adds no database table, mailbox
kind, roster service, cursor, vector index, per-participant page, or pruning
workflow; the admitted committed transcript is evidence and the single page is
the only durable room-intelligence owner.

Managed automations additionally carry one immutable owner scope from their
exact current seed or registered dynamic identity. Member seeds may reconcile and execute only
on personal/direct routes; authenticated-group seeds may do so only on live
non-direct Linq/iMessage or Telegram routes. Reconciliation archives every
nonterminal wrong-owner record, and claimed occurrences revalidate the current
seed and live route before lifecycle hooks, evidence, provider/model work,
tools, delivery, and commit. Caller-supplied unscoped seeds retain their prior
compatibility behavior, and mutable tags, slugs, titles, or instructions never
acquire this authority. The post-onboarding choice point is the one registered
dynamic member identity; dynamically generated experiment-lifecycle seeds stay
on their existing separately owned path until that owner exposes an exact
identity resolver.

The post-onboarding choice point is one ordinary managed one-shot. Answered
onboarding schedules it 21 local-calendar days after completion; maintenance
gives older eligible members one future same-weekday catch-up and keeps the
installed occurrence stable. A claimed occurrence revalidates canonical
onboarding state, then uses the ordinary scheduled-turn planner, current direct
conversation, and a vault-readable shell. Its exact immutable identity adds one
developer-level read-only policy, removes hosted dynamic mutation tools and
external network access, and selects a filesystem-read permission profile in a
fresh ephemeral one-shot Codex process. The fresh process replays the current
session's committed conversation history but never resumes or replaces that
session's ordinary provider thread. The ordinary save and ingestion rules are
suspended only for this occurrence. The automation asks one low-pressure
question or skips, and it cannot change goals, plans, memories, experiments, or
automations before the member replies.

No built-in member-facing group social automation currently ships. The removed
Sunday superlatives ID remains only as a permanent retirement tombstone:
reconciliation archives an old persisted record with that exact ID, and a
claimed occurrence fails closed before lifecycle or model work. This guard
cannot install or configure an automation. Future group features can use the
existing explicit `authenticated-group` owner scope; any feature-specific
activity, evidence, identity, or participant policy must be designed with that
feature rather than embedded in the generic ownership boundary.

The removed biweekly product-notes automation follows the same permanent
retirement contract. Its historical immutable ID is not a seed:
reconciliation archives active or paused persisted copies, and a claimed
occurrence fails closed before lifecycle or model work. Direct product-update
questions remain supported through the ordinary conversation prompt and its
canonical public changelog and feature-catalog feeds; retirement removes only
the unsolicited recurring note.

Web then captures the current roster and exact active grants, decrypts the
bounded encrypted snapshots owned by those share rows, and returns every member
with every requested scope as `not_granted`, `granted` plus `missing`, or
`available`. A current exact-scope grant also returns its canonical activation
time as bounded authorization metadata; it is not causal consent proof. The
grant metadata and snapshot reads stay separate: an unsuspended member with
current health-data consent retains `granted` metadata while product access is
inactive, but Web does not select or decrypt that member's ciphertext and
returns `missing`. Suspension or health-data withdrawal still removes the grant
from this disclosure result. The challenge page may treat that grant as
best-effort social entry only when the
same participant/scope was recorded `not_granted`, the access tool returned an
eligible provider creation second inside the current native send attempt, the
grant activated within 24 hours after it, and the finalized metric, window,
and stakes are unchanged. Link delivery, idempotent replay, reused offers, and
every missing, older, late, or mismatched case require ordinary confirmation.
Health projection
delivery conditionally replaces the complete
encrypted snapshot on the exact active share generation. Revoke and regrant
clear it transactionally, and regrant rotates the share id. The explicit
`device-sync-status.v0` grant instead authorizes one live bounded Web derivation
of public source labels, coarse state, and honest timestamps; device facts are
never stored in the share snapshot.

Every newly produced shared health observation carries canonical public source
provenance. Daily health records use a stable `date.source` key and expose one
record per available source; `workouts.v0` keeps its seven-day envelope and tags
each workout item. Its original thirteen-workout daily bound applies separately
to each admitted source, so a legal eight-source day can retain 104 tagged
workouts; legacy unsourced days remain bounded to thirteen. Cross-source values
are never ranked, selected, merged, or dropped. Normalization is limited to
duplicate facts that already belong to the same public source. Meal-derived
totals identify Murph as their source, while
single-owner profile, timezone, and group-email authority records remain
unchanged. The existing `device-sync-status.v0` item list already represents
each source independently. Source-bearing recent-date scopes admit up to eight
public sources across seven civil dates, so their complete parser bound is 56
records rather than a lossy seven-record cap.

No shared projection lands in a personal or group workspace. Legacy
`vault-share.delivery` and `vault-share.revoke` mailbox rows are skipped before
payload fetch or decryption, and v2 restore excludes
`derived/vault-share/**` and `vault-share/**`. Challenge logic starts from
knowledge-page participants recorded as `in`, joins the `read_shared` matrix by
the group-membership-scoped `participantId`, treats a real zero as data, and
names missing participants instead of ranking absence as zero. The model never
receives the global hosted member id. The full behavior, privacy shape, and
consumer-first cutover live in
`agent-docs/product-specs/group-challenge-data-diagnostics.md`.

## Hosted Assistant Ask

### Operator tasks

Allowlisted Web operators may admit one target-runtime-bound `diagnostic` or
member-bound `member_message` task. A diagnostic target may be an active
personal or group runtime. `HostedOperatorTask` owns only audit/status and the
encrypted private diagnostic result. The existing encrypted system mailbox is
the work queue: diagnostics reuse `assistant.ask.requested`, while messages
reuse `assistant.notification.requested` and the ordinary transcript/outbox
delivery path. The exported Web admission function is the single entry point
for Ops, workflows, and future cron callers; callers supply a stable
idempotency key rather than creating another scheduler or delivery owner.
The diagnostic starts one direct `executeOperatorDiagnostic` turn. Trusted
runtime code binds the exact target workspace plus, when present, only the
hosted Codex `sessions/` directory. The read-only child can inspect `.runtime`
but cannot write, use the network, load workspace configuration, or invoke
effect or delivery tools. Its answer returns directly to the existing
encrypted, expiring Ops-only result owner; it does not enter the member
disclosure-review composition.

Diagnostic results expire 48 hours after `completed_at`. Ops reads suppress
expired results immediately; the hourly control-plane retention job clears
`result_encrypted` in bounded, indexed batches. Task audit/status and
idempotency records remain intact, so result expiry cannot replay a task.

Assistant Ask is one typed request/reply primitive over the existing encrypted
hosted mailbox. `assistant.ask.requested` carries one bounded question to an
authorized target runtime, and `assistant.ask.completed` returns one bounded
answer to the bound caller runtime. The first adapter is a private member asking
a joined group Murph. `apps/web` derives the exact group runtime, membership
generation, origin, expiry, and private return route from the signed caller and
web-owned rows. Before an Ask or handoff, the private runtime lists the caller's
current membership page. Each entry carries its opaque membership generation,
existing title, Murph member count, per-group action availability, and an
independently available live chat roster summary: real human participant count
plus requester-authorized Contacts names, masked phone hints, or a generic
email marker. Provider handles remain transient. For Linq groups, the durable
exact route remains available unless a complete current provider roster
affirmatively shows that the route's sending account has departed; transient
roster reads do not turn it into a false negative. Sender presence is derived
independently from participant parsing, roster bounds, identity resolution, and
the optional Contacts overlay, so presentation failure cannot make a departed
sender actionable. A missing route, unsupported roster, incomplete roster,
provider failure, or optional Contacts failure is scoped to that entry; it does
not hide otherwise usable memberships. The model resolves identity across all
matching destinations before applying action availability, asks a natural
clarification when several entries fit, and never silently selects a usable
group by discarding an unavailable match. It passes only the exact returned
`membershipId` with the bounded question or handoff context and never exposes,
invents, edits, or derives the identifier. Before a new Ask or handoff is
queued, Web repeats the same bounded live provider check outside the database
transaction, then locks and revalidates that the exact membership belongs to
the requester, is still active, points to the expected group runtime, and
retains route authority. Leaving and rejoining creates a new membership id, so
an older clarification is a stale generation.
Ask and handoff replay remain pinned to the stored membership id; no title or
participant matcher, target digest, directory, or selector state exists.
After Temporal accepts each pointer-only mailbox signal, Web starts the
same payloadless, no-retry direct `ensure-processing` latency hint used by Linq;
Temporal remains the only durable wake and reconciliation owner. The target
child receives the server-bound requester membership `participantId`, which
must exactly match the `read_shared` member used for first-person references;
display names, handles, and member order are never identity fallbacks. The
paired mailbox rows are the only durable operation state, and the answer remains
untrusted data when the private runtime composes its follow-up. A joined-group
Ask request and every accepted-input completion are safe to admit through the
runtime's narrow pre-checkpoint system prefix: the detached read has no resident
write or delivery authority, and every completion can use only the existing
output-only continuation or fixed fallback surface. Consented-member requests
still wait for the ordinary checkpoint boundary before starting private work,
but a completed reviewed answer no longer waits for a routine idle snapshot.
The existing causal cutoff, session binding, deterministic outbox key, and
provider-entry authority recheck own ordering and replay safety without a
second checkpoint gate. Each joined-group completion that predates pending personal
input owns one foreground-causal assistant pass and queues its response through
the ordinary idempotent outbox. A progressed safe causal pass re-enters that
same bounded pass loop so another already-imported safe item cannot fall back to
the idle checkpoint; newly arrived personal input always runs first, and no
progress, retryable failure, cancellation, or mailbox-budget exhaustion stops
the drain. The cutoff uses the input's occurrence time from the bounded
accepted-input batch already owned by a fresh turn. When no fresh batch exists,
the cutoff reads the existing complete pending-input index; missing, incomplete,
or invalid index evidence fails closed without repairing or compacting state on
the reply path. A typed `cannot_answer` bypasses provider paraphrase and queues
the fixed unavailable-evidence response exactly, so it cannot be restated as an
expiry or execution failure.
That ordering ends at durable intent creation: the outbox retains its
established same-turn predecessor boundary, so a cross-turn carrier retry does
not freeze later live conversation. No Ask-specific coordinator, receipt state
machine, or second queue owns this ordering.

The reverse `consented_member` adapter lets an authenticated group Murph ask
one current member's private Murph under a separate exact grant. Web/Postgres
owns an immutable, group-visible natural-language permission encrypted with the
existing hosted member private-field secure-box under the synthetic group
runtime, plus an append-only per-membership grant generation. The permission row
id and encrypted field are bound into AAD; plaintext is opened only after the
exact group or member authority has been established. A current member creates
that grant only by adding the exact Like reaction to the exact server-authored
consent message;
membership never implies the grant, and the Like cannot create membership. The
group model may select only a current opaque `grantId` returned beside that
member and permission by `read_current`. Web binds every hidden identity and
revalidates the group, personal runtime, membership generation, grant
generation, permission digest, origin, expiry, and runtime fence at admission,
before the personal read, and before disclosure completion. Accepted-input
delivery also revalidates the same authority in the existing Linq egress
transaction that claims provider dispatch. It carries the completion mailbox id
as its causal anchor, so a revoked, expired, mismatched, or unanchored queued
answer is terminal before provider entry. Leave/rejoin and revoke/regrant
therefore invalidate old work. One
trusted accepted-input or scheduled-automation invocation owns at most one
consented-member request per exact grant; exact replay reuses it, a changed
question for that grant conflicts, and another current grant in the same
invocation remains independent without creating an implicit roster fan-out API.
The initial turn of a claimed canonical scheduled group occurrence reuses the
ordinary group runtime. Its existing scheduled group-tool factory attaches the
same bounded group port only after route authority resolves a non-direct thread,
and the notification retains it only with runtime-minted occurrence authority.
Ordinary notifications and manual, direct, unknown-audience, or local cron runs
do not receive that group capability.
A scheduled Codex turn starts every needed member ask, then uses ordinary shell
waits and exact replay to poll each accepted `ask_member` call until it returns
completed or unavailable. The existing request expiry bounds the loop. Web
returns a completed result only after the ordinary cron owner revalidates the
current canonical automation and non-direct route immediately before the tool
call, and Web revalidates the exact request and completion, member, grant,
permission, personal runtime, origin, expiry, and runtime fences. An unavailable
result ends that request without an answer. Scheduled completion never wakes the
group runtime, starts another provider turn, creates a group outbox delivery, or
holds a callback open while the member runtime works. The
reviewed answer remains untrusted data rather than consent for an external
action, and the ordinary scheduled turn may use only tools independently
authorized by their existing owners. It never gains access to the grantor's
personal runtime or connected accounts.
Candidate and reviewer provider usage flows through the existing
hosted usage ledger with deterministic request, attempt, stage, and provider
ordinal identity; usage recording is best-effort and never controls disclosure.

Assistant Ask and Assistant Notification are complementary cross-context
boundaries. An Ask runs a read-only pass inside the selected target context and
returns one bounded answer without writing there. A Notification delivers one
route-bound payload without opening the destination context. Trusted adapters
may select an existing membership or exact current-sender relationship, but
they do not mount or merge conversation state between contexts. The explicit
private-to-group handoff is the narrow copy exception: the host attributes one
consented, bounded result and commits it as standalone assistant context in the
canonical destination transcript; it never copies the source transcript.

The current-sender Assistant Ask adapter is a single first-party, one-time
personal-runtime request path, not a grant shortcut. The group model exposes
`ask_current_sender` with one opaque `message_ref`, allowing each independent
request in a mixed-sender turn to be submitted once. Trusted runtime code
accepts only a ref from the current non-direct group turn and sends that
server-owned origin. The model infers group, private, or genuine audience
ambiguity for that exact ref. It cannot supply a sender, member, question,
destination address, or route.

Web is the sole admission owner. In one transaction it reopens the exact
encrypted source wake, preserves native reply evidence, revalidates the live
group route, resolves the source author through the canonical channel identity
index, and translates the inferred audience into a result destination bound to
that source. A group read first
requires a trusted notice delivered against the same exact accepted message.
A private request must resolve a current same-channel direct-member route before
enqueue or it returns immediate recovery guidance. Genuine audience ambiguity
stores one ten-minute group-and-sender clarification pointer containing only
the exact original input/session, causal sequence, expiry, and resolution. Its
replacement is causally monotonic, and only a later exact input from the same
sender may resume the original request. Failed admission rolls the provisional
claim back. Within one assistant invocation, current-sender clarification and
continuation transitions use the existing stateful dynamic-tool chain in
provider request order, so a later continuation cannot start its notice or Web
effect while an earlier clarification is unsettled. Independent new exact-ref
requests retain their existing concurrent path.

At the accepted App Server request boundary, immediately after strict tool
parsing and before dynamic-tool lane selection or the pre-tool hook, the
runtime records one turn-local decision claim per exact accepted ref in App
Server request arrival order: clarification, group delivery, or private
delivery, including whether that action starts or continues a request. A
different same-ref decision fails before a notice, Web admission, or
clarification write. Exact repeated group decisions share one in-flight notice;
notice failure retains the group claim for the rest of the invocation rather
than permitting a private switch. Different exact refs remain independently
concurrent. This invocation-local claim adds no persisted state; Web's
canonical exact-source request identity remains the durable replay fence.

The canonical deterministic request id binds the group runtime and exact
accepted input. The mailbox request persists one `current_sender_personal`
read target and a separate fixed result destination: `origin_context` or a
same-channel `requester_direct` route. The permission digest remains the
destination-specific disclosure policy. The result destination is not part of
request identity, so replay may reuse the exact choice but a replay that tries
to switch it conflicts against the stored request. Admission locks the
canonical id with the bounded former request ids and admits or replays at most
one representation. The personal candidate pass and outgoing reviewer receive
the already-fixed permission; the reviewer returns only `allow` or `deny` and
cannot choose a member, route, or result destination.

Group completion and non-disclosing fallback use the shared canonical
`assistant.ask.completed` identity for the originating group. Private
completion uses a separate deterministic queue-only
`assistant.notification.requested` containing the exact reviewed text for the
same sender's current same-channel direct route, with no external group-route
authority. Completion revalidates the persisted request, exact source, fixed
result destination, expiry, runtime fences, and route. If an answered
`origin_context` completion was validly persisted but the current sender loses
personal runtime access before group provider dispatch, provider-entry
authority requests the existing fixed non-disclosing fallback instead of
stranding the group terminal. Malformed completion envelopes or destination
mismatches still fail closed. If a private route is lost after admission or at
provider entry, or if the request expires before prepare, Web
discards the private answer and persists a fresh fixed `cannot_answer`
completion to the already-authorized originating group. The private delivery
identity cannot occupy that group fallback identity. Exact replay returns the
persisted terminal experience. Once the group fallback commits, private
provider-entry replay recognizes it before considering a recovered route and
returns that same terminal. If a private completion commits but its detached
control response is lost, expired control replay re-hands the existing private
effect; its provider-entry owner alone may convert it to the group fallback.
The expired control path never creates a competing terminal beside a valid
private effect. A terminal or unavailable control response
without a valid persisted completion is never successful consumption.

Rolling-deploy compatibility is transport-only. New Cloudflare callers send one
strict body marker, which old Web rejects as an unknown field. New Web rejects
deployed unmarked `ask_current_sender` calls because an old runtime cannot prove
that the required exact-room notice preceded the personal read; during Web-first
rollout, those optional group consultations fail closed until the runtime is
recycled. New Web continues to accept deployed unmarked
`message_current_sender` calls because their private destination has no room
notice prerequisite. The undeployed dual URL marker, model-authored destination
dialect, and intermediate request-id alias are absent. Already-accepted former
`group_sender` / `group_sender_private` mailbox work drains under its stored
request id, target kind, and permission digest, while new work writes only the
unified target and separate destination. After all old runners are
recycled, wait the ten-minute request TTL plus the one-minute detached-queue
retry margin (eleven minutes total), then remove the old action parser, former
request-id readers, and neutral-permission drain branch together. This path adds
no classifier turn, service, queue, workflow, grant, route selector, or
reconciliation owner. Its one clarification table reuses existing retention and
account-deletion owners.

The target runtime keeps its resident foreground Murph as the sole model with
direct canonical-write and outbound-sender authority. Beside it, at most one
detached ask or diagnostic child may start a separate one-shot Codex App Server
process; clinical document extraction has its separate bounded contract below.
Group/member asks keep `executeReadOnlyAssistantAsk` and
`murph-group-read`, which hides private runtime state. Authenticated operator
tasks instead call `executeOperatorDiagnostic` with
`murph-operator-diagnostic-read`, the bound workspace including `.runtime`, and
only the hosted Codex `sessions/` directory as an optional second root. The
model chooses neither roots nor profile. All detached children start in an empty
temporary working directory with approval policy `never`, no inherited shell
environment, and no network, project configuration, mutation, effect, or
delivery authority. Only member disclosure flows use the separate reviewer.
The child never shares the resident process, provider thread, interruption
domain, or route grant. A claimed detached request publishes its existing expiry
before preparation marks the workspace dirty. Ordinary idle checkpointing waits
for that request to settle or expire, including preparation and child execution;
completed background work adds no idle delay. At an actual checkpoint, invocation
return, fence loss, workspace replacement, or shutdown boundary, the runtime
aborts and awaits the exact owned child before releasing the workspace. Further
asks remain pending in the same mailbox; there is no second queue, projection, table, workflow, container,
or general agent registry.

For a consented member or a fixed-audience current-sender request, the
private read-only child receives the exact permission context and produces a
candidate from the member workspace. One separate fresh-context outgoing
reviewer receives only that immutable permission, the exact question, and the
candidate; it has no member workspace, history, application tools, network, or
delivery authority. It returns only `allow` or `deny` and cannot rewrite,
redact, select an audience, or select a recipient. A candidate `cannot_answer`
returns directly without another model turn. An allowed answer enters only the
target-bound completion adapter. A denied, invalid, failed, or stale result
uses the existing non-disclosing terminal behavior and never changes the
persisted audience. This adds no fan-out, scheduler, policy engine, result
table, or second service.

## Hosted Connected Apps

Engine-owned `read` is a separate allowlisted operation on the same signed
boundary, unavailable in model-facing schemas. Web verifies active member
ownership and toolkit, forces provider identity arguments and pins Gmail
`20261105_00`, Google Calendar `20261111_00` and Outlook `20261112_00`.
Direct JSON-string data is decoded before the ordinary result compaction and
413 budget checks, then returned in `{data: ...}`. Deploy this Web contract
before the runtime; `CONNECTED_APPS_REQUEST_INVALID` reports old Web coverage
failure without changing acquisition paths.

Connected apps expose exactly three assistant tools: account management, semantic tool search, and execution. `apps/web` owns the Composio API key, durable per-member Tool Router session id, short-lived member-bound connect intents, account verification, server-owned built-in service tool allowlist, server-held OpenWeather authority, server-owned fixed-write allowlist for primary-calendar creation and bounded Gmail/Outlook email sending, and branded OAuth completion UX. The hosted runner reaches that authority only through the existing signed `web-control.worker` boundary; Composio credentials, session ids, OAuth state, OpenWeather credentials, and connected-account provider tokens never enter Codex env or prompts. Composio owns provider schemas and raw execution results for its tools. Murph applies a session-level read-only/non-destructive policy, explicit multi-account selection for connected-account tools, and accountless execution only for server-allowlisted built-in service tools. The existing current-weather tools use direct custom-auth execution through Composio. One fixed web-owned One Call read accepts only bounded latitude and longitude, requests only official national alerts, and returns a small normalized alert projection. It adds no scheduler, state, cache, or user-defined weather threshold. The direct and scheduled alert guidance must not deploy until One Call 3 is active for the exact production key and a signed Web-control smoke read returns a normalized success, including a valid empty alert list. Deploy Web first when activation and assistant deployment cannot happen together. Primary-calendar creation and bounded Gmail/Outlook email sends share one exact server-owned direct-execute policy table. Every route pins its toolkit and provider version, requires agent approval plus an active owned account from that toolkit, rejects missing, blank, unsupported, or server-owned model arguments before egress, and forces provider-owned fields such as the primary calendar, sender, and Outlook Sent-copy behavior. Email sends additionally require current accepted user input in a private direct turn at the assistant runtime boundary; scheduled, group, maintenance, system-notification, and output-only turns fail closed before provider egress. Failed or ambiguous writes are non-retryable; ambiguous email outcomes are reconciled only against a narrow recent Sent-mail window matching the primary recipient, subject, and substantive body, and uncertain results remain unknown.

Connected-app search reconciles provider connection metadata with Web's exact
service-tool allowlist and the credential reader used by execution. Only returned,
allowlisted actions receive member-account-free execution guidance; missing server
configuration does not become a member connection request. Personal account
metadata and approval remain unchanged. Mixed service searches discard upstream
cached connection plans that contradict this host-owned boundary while preserving
tool schemas and search errors. This projection adds no network call or state.
The connected-app skill reuses complete schemas within the same turn and scope,
while retaining live account/approval checks. Reads use available provider
window, page and field controls; pagination and attribution evidence remain
visible. Different capabilities or explicit schema-invalid results trigger
fresh discovery. No cross-turn schema or account cache is added.

Hosted group runtimes execute as synthetic thread-container members, not as any participant's personal account. Turn planning derives that scope from the existing conversation audience and makes it part of the thread contract. Group turns omit personal browser, phone, Family, wearable-connect, and connected-account management authority; connected-app search and execution remain only for server-allowlisted accountless service tools. The web control plane independently rejects personal Family, wearable authorization, and connected-account operations for thread-container members. Group-owned management, sharing/join flows, and explicitly room-routed automations remain separate authorities; a personal Settings page never configures a room. A group newsletter is an ordinary automation whose instructions reopen the private editorial skill and record its chosen delivery and exact scopes. Its slug and instructions grant no capability, and cron never recognizes newsletter metadata. Current-chat editions use the ordinary consent-aware shared read and bound-route conversation outbox. Any scheduled non-direct group cron occurrence may instead use the generic one-shot group-email effect: `murph.group_data` prepares address-free authorized facts through `read_shared audience="group_email"`, then `murph.group_email` accepts a recipient-free `send_email`. Preparation derives the group from the signed runtime member and keeps its private authorization proof outside model-visible output. Send persists the proof plus HTML on the existing assistant outbox parent and ends the turn so the group outbox cannot duplicate the edition. The outbox reports an accepted parent to cron immediately, Web marks it sent only after current-authority revalidation and durable recipient fanout, and the existing cron reconciler settles the occurrence without another model turn. Recipient intents use only the generic outbox retry lifecycle. Bounded readers recognize prior newsletter idempotency keys and proof fields solely to drain already-accepted effects; new writes use generic group-email names. Because group-email `From` identity is spoofable, replies may converse and read current group context but cannot mutate automations, join policy, group presentation, or other durable room controls; those actions require the authenticated group-chat route.

The recent-member Growth table supplements personal mailbox counts with retained
Linq inbound provider receipts for the newest 20 real accounts' currently owned
home and pending chats. It groups duplicate provider receipts by message lookup
key and excludes keys already represented in the member's conversation mailbox.
Counts use receipt timestamps, including before activation. This bounded read
uses operational columns only and creates no executable mailbox work or new
analytics state. Global retention/snapshot definitions remain mailbox-owned.

For retained group-participant activity reporting, an authenticated non-direct
Linq or Telegram mailbox wake may carry the internal member id already accepted
by Web ingress. That optional encrypted fact is group-only, immutable
admission-time analytics identity; it is not model input, display data, or
runtime entitlement authority. Direct wakes reject it. The growth projection
uses current blind-index resolution only for legacy wakes and unregistered Linq
participants, falls back to the existing keyed opaque sender identity when no
legacy registration remains, and omits valid group-email wakes because that
channel has no authenticated per-sender attribution. Mailbox content retirement
remains authoritative over analytics: the projection never decrypts a row after
its content-retirement marker is set, reports any affected rolling count as a
lower bound, and withholds a week-over-week comparison when either weekly
window has incomplete group-sender evidence. Missing unretired content remains
an integrity failure. The existing authenticated daily growth snapshot is the
only durable history owner for these anonymous aggregates: at each UTC date it
stores the completed prior-day and completed trailing-seven-day distinct-sender
counts only when their group evidence is complete. These windows use durable
mailbox receipt (`HostedMailboxItem.createdAt`) so a provider event delivered
after the daily capture cannot later rewrite a completed day; provider event
time remains payload/decryption and conversation evidence only. The date-keyed
upsert makes
same-day cron and ops-page retries idempotent. Public lifetime message volume
stays in this existing growth projection rather than creating a separate
analytics service. Successful Linq outbound remains owned by the Web delivery
ledger. Successful conversational Telegram and email outbound remains owned by
the runtime outbox: a newly delivered eligible intent carries a durable pending
receipt marker, and a bounded best-effort signed Web-control callback records an
anonymous SHA-256 lookup receipt keyed from the authenticated member, channel,
and stable outbox dedupe key. One eligible outbox intent contributes one
receipt regardless of provider chunk or message-id count. The receipt primary
key makes retries, replay, and a crash after central commit count exactly once;
a failed callback never changes provider delivery state. Pending receipts reuse
the outbox intent's existing `nextAttemptAt` clock: the durable delivery write
arms the first attempt, callback failure defers it by one bounded minute, and a
successful callback clears both the marker and deadline. Sent pending receipts
participate in the ordinary assistant wake projection without blocking later
delivery on the same conversation boundary. Idle runtime passes scan at most
eight due receipts, checkpoint that recovery pass, and preserve an immediate
wake for any remainder, so a cold restore or a backlog converges without another
mailbox item or user action. All recovery remains outside the foreground reply
critical path and introduces no second queue or state owner. The strict persisted
outbox marker advances hosted runner state schema to version 17 before any runner
invocation. A version-16 Worker rejects that Durable Object state before it can
restore and quarantine the newer outbox record, making version 17 the
Cloudflare/runner rollback floor once deployed state is established. The
Telegram/email receipt contribution excludes message reactions and ephemeral
progress sends:
neither is an outbox-backed conversational delivery, and those progress paths
have no durable successful-delivery owner that can support truthful replay-safe
accounting. The existing Linq ledger contribution remains unchanged.
Group-email fanout counts one message for each successful recipient child and
zero for the planning parent. The empty migration is the explicit
Telegram/email cutover: no unavailable pre-cutover history is reconstructed.
Growth snapshots count receipt rows by
Web database `recorded_at` for `[prior_day_start, snapshot_date)`, while the live
read begins inclusively at the latest snapshot date. A late acknowledgement
therefore increases the live window monotonically and cannot rewrite a completed
UTC day; the 5,000 historical base and all-channel inbound count remain
unchanged.

An attribution integrity failure
is reported and creates null activity values only when no same-date row exists;
on retry it leaves any existing activity values untouched while still updating
the snapshot's revenue, member, and message aggregates. The cron returns a
failure after that legacy snapshot write so monitoring and an authenticated
manual rerun can recover the same date; Vercel does not retry failed cron
invocations automatically. The ops-page snapshot-capture branch may also
recover the date before the normal live dashboard read. That read retains its
existing integrity-fail behavior for missing unretired group evidence. Legacy
or incomplete windows stay null, and the existing 30-day snapshot projection
shifts each row onto the completed day its
windows ended instead of reconstructing identities after mailbox expiry. These
metrics count the retained sender population received by Murph at read or
capture time. Account
deletion removes personal and owned group-container rows; activity retained in
another member's shared-group container follows normal content retention
instead of a durable deletion-timestamp trail in anonymous analytics.

External conversation directness is three-state authority. Explicit direct evidence and the local no-route fallback permit private-member context; explicit non-direct evidence permits synthetic group-container context; an external audience with unknown directness is unverified and receives neither authority. One conversation-scope resolver owns that classification from a single target-bound `threadIsDirect` fact; actor equality and participant delivery kind do not establish a private audience. Stored directness applies only to its stored audience, and an allowed session rebind clears it when the audience changes without fresh directness evidence. Unverified inbound conversations receive a deterministic audience-safety reply without starting the provider, unverified notifications skip before every model or exact-text delivery path, and provider planning rejects unverified audiences as a final boundary assertion.

Assistant-authored cron schedules require a literal wildcard in either day-of-month or day-of-week. The shared automation tool argument schema rejects combined restrictions before creation or schedule replacement and returns repair guidance through the existing validation feedback. Finite recurrences keep their repeating days in the schedule and their exclusive expiration in `activeUntil`. Canonical cron retains standard OR semantics for existing records and operator workflows; inspection and patches without a replacement schedule remain compatible.

A private hosted monthly usage review is a managed automation pinned to
GPT-6.2 Sol medium. Its verified private hosted occurrence uses the existing
isolated conversation/provider-turn profile: it neither resumes the member's
provider thread nor replays committed chat history. Canonical context and the
ordinary tool and delivery authorities remain available. Other scheduled
automations use the same isolated profile and read committed chat history
instead of the provider thread: a scheduled turn's tool declarations differ
from a reply's and `thread/resume` cannot replace tools, so sharing the thread
only made each side restart the other. The conversation's provider thread
belongs to its reply turns. Every notification turn preserves the foreground
resume binding on success and on failure, and its message reaches the reply
thread as an unseen transcript entry. A provider turn that does not complete
never saves a binding; only a saved thread that would not open is dropped, so
the retry starts a new one. A group turn that fails after its held draft
entered reconsideration also drops the thread, because the thread then holds a
draft nobody received; a completed reconsideration keeps the thread, since its
instruction records that the draft was unsent. A reply thread's tool
declarations must not follow live room state: the game lore tool is declared
for every Linq game-room reply and its handler refuses when no game is live,
because a declaration that comes and goes restarts the thread each time. The
review reads bounded
current-member diagnostics from
the canonical hosted AI usage ledger, preserving recorded allowance costs and
explicit missing/truncated coverage. Existing sanitized turn profiles attribute
tool output bytes; bytes are not token counts or per-tool dollar charges. The
vault stores no duplicate ledger. It can change only suitable active ordinary
automation model overrides through inspected-version patches; explicit member
preferences, managed pins, instructions, routes, and timing remain intact. Model reviews use
`automation.inspect` with `view=model_review`: ordinary records retain complete
instructions, references, host-resolved ownership, model override and version;
managed records explicitly omit instructions because their model is preserved.
This read-only projection skips scheduler timing and execution-history reads.
The engine's `inspect_models` action batches up to ten exact ids through that
same port, deduplicates ids, and returns at most 24 KB of whole records. Oversized
or remaining records appear in `requiresIndividualInspection` for an exact
single read; missing records are explicit, and unexpected read failures use the
ordinary tool-failure boundary. There is no parallel host protocol or new store.
Omitted/default `view=full` preserves ordinary inspection diagnostics. Each bounded batch or individual audit
readback is rendered separately to avoid combined-output truncation; missing
ownership or incomplete ordinary instructions forbids a model change. One
bounded de-identified usage audit enters the existing product feedback owner,
with member-and-occurrence idempotency, a server-keyed HMAC identity, and no
member linkage in the persisted row. The dedicated signed usage-feedback route
fails closed on older Web consumers; it never falls back to ordinary feedback. The review stays silent. Its managed identity grants no support escalation
or email capability; ordinary scheduled turns still cannot submit feedback.

Hosted automation writes use a narrow root-turn tool backed by an invocation-scoped automation port. The already-bound member or synthetic-group runtime vault remains the sole owner of canonical automation records; the tool adds no service, credential, transport, or second record owner. Ordinary model-authored saves omit a recipe key and receive a generated `automationId`: titles may repeat, and existing records are patched only by exact id. An ordinary save with trusted accepted-input scope takes its id from that input and the first empty slot, so a later run holding the same input gets the stored record back, with its title and instructions and `created: false`, before it can write a new one. This is positional replay, not payload identity: it reports what is stored, not that the new request is satisfied, and the model reconciles the two. A scope that omits the owning input, including a partial mailbox import, can still create another record. A current loaded skill may supply only its exact stable, non-title-derived recipe key so a singleton product recipe can be rediscovered; inspection returns its authoritative id and every patch uses that id. The markdown owner stores that key in the existing slug field and otherwise derives an opaque id-based slug and path solely for schema and rollout compatibility; legacy aliases remain readable, while fixed managed automations retain their registered identities. Ordinary hosted model processes use the native `murph-member-workspace` permission profile: they retain normal workspace and temporary-file writes plus automation reads, while `bank/automations` is read-only at the filesystem boundary. The root-turn automation port remains outside that profile, and local operator CLI mutation behavior remains unchanged. Relative one-shot day words resolve from the persisted accepted input's ingress receipt time, with the stored event time only as a legacy fallback; if one delivery context spans different calendar dates in the requested IANA timezone, the host requires an explicit date instead of choosing a context-wide day. DST gap and fold recovery stays root-turn-local as an insertion-ordered collection keyed by an opaque recovery correlation and trusted date: each failure returns its key, each unresolved reminder receives a target-specific question in delivered and transcript text, and only a successful explicit-date owner mutation echoing that exact key and date removes the entry as completed. The correlation is stripped before the canonical owner call and grants no mutation authority; every executable or locally invalid correlated retry must match an existing exact key and date before owner execution or recovery-state mutation. An invalid matching retry retains the original target-specific entry, while an unknown, consumed, dismissed, or mismatched correlation is rejected without minting or resurrecting one; omission or a failed owner call leaves existing obligations untouched. The opaque key, rather than mutable title text, correlates an explicit retry or withdrawal with its exact pending DST question. When the participant instead withdraws the reminder or supersedes its trusted date, one active-root, offered-tool dismissal carrying that exact key and date removes only the matching ephemeral entry without calling the automation owner; any replacement date then proceeds as an ordinary independent save or versioned patch. No-reply or response-card delivery remains suppressed until the collection is empty. An authenticated hosted conversation may edit, pause, archive, or reactivate any automation in that vault even when the record stores an older route. New records and explicit retargets persist only the trusted current route instead of model-supplied locators or directness; ordinary edits preserve the stored route. Scheduled automation occurrences enter the same conversation turn planner, prompt stack, thread policy, skill surface, and dynamic-tool assembly as attended turns. The stored automation instructions are the user request; occurrence and delivery facts are trusted turn context, and send-or-skip JSON is only the delivery envelope. Canonical automations may also own a bounded list of exact generic record references; scheduled execution persists them on the existing outbox delivery and exposes them with `automationId`, occurrence timestamps, and `supportSeriesId` to the next ordinary cross-session direct-chat turn as routing and interpretation context only, never mutation authority. Tool availability still follows the ordinary invocation's actual ports, audience, accepted-input evidence, and effect-owner checks rather than the trigger origin. A detached `assistant.notification.requested` system event without a valid occurrence is not a scheduled or user turn: it uses an isolated output-only formatter with no conversation history, private context, resume mutation, or tool and network surface, while the platform retains delivery ownership. That formatter runs as a fresh ephemeral thread on the resident App Server; its thread-local deny configuration leaves the ordinary provider-process launch identity unchanged. Unauthenticated group-email replies remain read-only because their audience does not authorize durable room controls, not because they use a separate assistant profile. Explicit arbitrary-route authoring remains a local operator capability. For every hosted Linq send, foreground or scheduled, persisted route data, binding delivery, session actor, invocation-local delivery context, and explicit target are only bounded hints. Immediately before capability or provider work, the existing Web egress owner resolves one ephemeral typed route containing the canonical target, target kind, direct/group fact, privacy-blinded conversation locator, and only the raw recipient and sender coordinates required by that provider call. Runtime delivery consumes no other recipient or thread source and reasserts the identical route before capability access and the idempotent provider-dispatch claim; a mismatch fails before provider mutation. Raw coordinates remain transient across that signed control-plane exchange and the immediate provider call; they are never copied into prompts, logs, outbox/checkpoint/Temporal state, or artifacts. Exact-message authority, durable groups, known-group no-fallback, personal current-home fallback, and authorized stale direct-thread recovery retain their existing owners. An authorized private scheduled occurrence can therefore perform native-card capability lookup without a foreground actor or inbound delivery context, while unresolved authority remains retryable without a marker or manual-repair protocol.

Detached phone-call results and usage-referral celebrations are the only
notification families admitted through the dirty runtime's pre-checkpoint
system prefix. Their server-generated event identities and idempotent delivery
make that latency shortcut replay-safe; generic notifications still wait for
the idle checkpoint. A blocked system prefix containing an assistant notification
requests that existing checkpoint promptly instead of waiting out idle batching;
its import and dispatch safety barriers are unchanged. A referral celebration recomputes its current-model
capacity label and receives only a server-resolved tone, Humor, and Unhinged
band, never transcript history. The existing minute recovery pass
re-signals the exact oldest unconsumed celebration mailbox pointers after a
failed Temporal signal, so mailbox state remains the only durable wake owner;
Web does not decrypt or replace their payloads. An authority-less legacy direct
Linq referral wake may already be persisted behind the runtime's advanced
import watermark. The local system-mailbox boundary therefore owns the only
compatibility action: for the exact referral event/dedupe/queue-only/required-
send/direct-explicit shape, it asks the existing signed external-route owner to
assert the frozen member, Linq channel, directness, and target before model
work. Success carries authority in memory through the unchanged audience guard
and provider-entry recheck, with no home-route fallback. A definitive stale
route becomes a typed terminal no-send for the same pending item so lane order
advances; authority-owner unavailability keeps the ordinary same-item retry.
There is no payload rewrite, replacement append, cursor rewind, migration, or
second reconciliation owner.

Tracked direct phone-call results use the Web-owned `HostedPhoneCall` row as
their only durable delivery owner and are intentionally Telegram-only. The row
stores one generation-scoped delivery disposition; a transaction advances a
pending result to a queued generation with the matching mailbox append. The
runtime then reports provider entry and terminal outcome through its existing
signed, write-fenced Web control plane before checkpointing. Mailbox, outbox,
journal, and Temporal state are transport and wake machinery, never delivery
truth. Safe pre-provider route loss returns the row to pending for a new
generation; provider success, definitive failure, and may-have-succeeded
failure become terminal delivered, failed, or ambiguous dispositions. One
route loss observed after that generation already crossed provider entry is
also ambiguous, never permission to resend onto a new route. One
terminal callback re-arms one oldest member-local obligation, so retention
expiry cannot fabricate completion and recovery adds no queue or scheduler.
The call result commits before its deterministic hook is signaled. That hook is
only a latency hint: after the existing bounded active retry window, the same
pre-armed per-call Workflow uses a 30-minute first durable timer and then a
24-hour low-frequency timer to re-read its exact call row. A dropped hook can
therefore delay recovery but cannot erase an accepted result or create another
Workflow.
The encrypted result itself owns the bounded optional direct-transfer follow-up
policy, so same-version stored recovery cannot lose that obligation. A
reader-only Web release must accept that field before this writer activates;
after the first policy write, reader-plus-writer Web is the operational rollback
floor independently of generation state. Group transfer authority is disabled
at both normalization boundaries and is outside this policy evolution.

Scheduled non-direct Telegram execution follows the same hint-only rule without Linq fallback: the signed Web route owner must assert the exact channel, synthetic container member, and thread before group tools or model work. That exact authority is persisted on the ordinary conversation outbox and reasserted against the same Web owner immediately before each Telegram provider effect. Missing ownership is retryable; changed or mismatched ownership fails closed without a repair queue or second route store.

### Hosted Relational Read Load

The hosted Prisma client uses PostgreSQL relation joins so nested member,
sponsorship, billing, consent, and thread-owner selections execute as one SQL
statement rather than one per relation. The existing selects and policy owners
remain authoritative. Read-only and read-first runtime allowance checks share
one fresh member projection within their request; mutating admission retains
its locked allowance read. Nothing is cached between requests. Synthetic
PostgreSQL proofs compare decisions and SQL counts with the former query strategy,
including direct, sponsored, and group access; query count alone is not evidence
of production CPU or latency improvement.

Mailbox fetch imports its bounded projection reader and mailbox parsers directly.
The append/decrypt store and broad parser barrel re-export the same implementations
for existing consumers, but are not startup dependencies of this route. Logging
uses the public observability entrypoint; provider identity uses the wearable
provider catalog without loading metric definitions. Optional ingress context
checks workspace existence in the same bounded envelope query, then verifies the
signed envelope outside the mailbox transaction. Callback authentication, nonce
admission, and runtime lock ordering remain unchanged.

Mailbox fetch diagnostics reuse the request-local Prisma timing collector to
record operation, pool-checkout, and physical pg query start offsets on one
monotonic clock. Query duration includes network, server execution, and response
decoding after checkout; it is not server-only SQL time. The physical-client hook
covers pooled queries and transaction statements once, and queued checkout
callbacks restore the requesting async context before dispatch. Existing
first/slow/failed request records expose only the first 24 timings per category,
counts, and query failure flags, never SQL, parameters, results, or error text.
These categories can overlap; they must not be summed as sequential phases.
Vercel's native infrastructure waterfall is configured separately through project
tracing for the production `/api/internal/hosted-mailbox/fetch` path. No tracing
SDK or new telemetry destination is required.

### Canonical Automation Support Lifecycles

Early onboarding stall recovery is a canonical one-shot enrolled by existing
idle or post-delivery managed maintenance. It uses the persisted onboarding
start plus fifteen minutes, has a thirty-minute cutoff, and uses the registry's
create-only lock so retries preserve existing, paused, archived, and legacy
sources. It adds no opening model call or onboarding state. Ordinary cron wake
projection, contextual send/skip evaluation, and outbox authority own execution;
see [the onboarding contract](agent-docs/product-specs/murph-onboarding.md#early-stall-recovery).

The vault automation record is the only owner of a support automation's schedule, status, route, optional finite `activeUntil`, exact plan-support `supportKind`, optional `plannedOccurrenceOffsetMs`, and reserved `system:support-series:<seriesId>` ownership tag. The offset preserves the relationship between a reminder and its planned event; execution resolves it against the exact scheduled occurrence and copies the resulting `plannedOccurrenceAt` into the outbox. Reminder-backed experiment completion identifies the canonical effect by experiment plus `plannedOccurrenceAt`, so multiple accepted notifications for one session still produce one event. Legacy reminder context without that planned time remains conversational only and uses ordinary plan-based session resolution. An automation may have at most one support-series tag. Once assigned, ordinary patch or upsert operations cannot remove or replace it; legacy unowned records may receive their first owner. Exact-series reconciliation atomically archives every active member outside the desired automation-id set while leaving user-paused members paused, and namespace reconciliation rejects duplicate ownership or one desired id assigned to two series. Plan-owned experiment, habit, and supplement support revalidates the immutable owner and its active status before provider work, immediately before delivery, and before commit. The active automation's typed support kind is the exact persisted support consent for habit and supplement plans; experiment support also requires its matching live `assistantSupport` switch. Execution re-reads canonical state immediately before delivery, archives an elapsed record when `now >= activeUntil`, and never sends after that boundary. Hosted save and patch widen a finite `cron` or `dailyLocal` cutoff that ends within the one-hour notification window after its final included occurrence to the end of that window, never past the next occurrence, so the final occurrence keeps the same late-run allowance as earlier ones. A one-shot `activeUntil` must be later than its scheduled instant. Required-send retries remain eligible only while that finite window is open.

A temporary break uses the existing versioned automation patch to replace the
recurring schedule anchor with the later of the requested local resume time and
the write time. The next occurrence is strictly after that anchor and the
consumed cursor. Daily and cron schedules keep their wall-clock times. Interval
schedules count the next interval from the effective anchor.

Automation evidence distinguishes intent, dispatch, and receipt. Enqueue state, generated transcript, provider transcript, and a delivery attempt prove intent only. Provider acceptance or a runtime `sent` state proves dispatch, not handset receipt or reading. Only channel delivery/read evidence or a later member reply that refers to the message proves receipt. Silence without receipt evidence must not become ignored support, non-adherence, or refusal.

All scheduled automation turns receive a shared context-before-questions policy,
independent of schedule kind, support kind, or managed ownership. It takes
precedence over exact saved question wording and ordinary send-cue defaults.
Before asking, Murph uses available recent conversation and bounded relevant
canonical reads when needed; it skips an answered question or asks only for a
useful missing detail within the agreed purpose. Evidence must match the person,
subject, and local date or occurrence. An old answer, a plan, unavailable
history, or topic overlap alone cannot suppress a still-needed cue. Quiet
occurrences retain independent required work and future scheduling. This is
model guidance through the existing scheduled prompt, not a new delivery gate,
state owner, compulsory read, or guarantee that omitted history was supplied.

Plan-dependent scheduled cues derive their target from the full current canonical
plan referenced by the automation and the occurrence's local calendar date.
The existing scheduled context policy gives that owner precedence over copied
anchors or targets in reminder text and prior cues. Explicit date-scoped plan
exceptions and saved pause/skip conditions retain their scope; a correction or
repeat does not imply a permanent rotation reset. Missing or conflicting plan
state suppresses the target-dependent cue without guessed targets or silent
repair. Fixed cues that do not depend on a plan retain their existing authority.
This is model guidance, with no new persisted state or deterministic target gate.

Ordinary recurring reminder conversation policy is resident in scheduled execution rather than copied into each automation record. An ordinary recurring reminder sends at every scheduled occurrence with its requested wording until the member explicitly pauses or changes it. Silence is not evidence: a lack of replies to earlier occurrences never skips a later one or adds a keep, change, or pause question, because many reminders, quotes, and countdowns invite no reply. The only reminder-specific skip is direct-conversation completion: a timestamped member report or assistant acknowledgment that this exact action was already completed in the current occurrence window skips only that occurrence. Availability conflicts, lifecycle preconditions, and other existing authoritative skip conditions keep their own owners. Known Murph-managed digests, maintenance, and closeout jobs are excluded from this reminder overlay. Persisted automation instructions retain only the durable user request; this adds no reminder-specific state or history.

Reply handling uses a different, historical boundary: the assistant receives a bounded ordered projection of provider-accepted outbox messages from the same conversation, oldest to newest, with an exact native reply or reaction target marked when one is attested. The model interprets the member's language against that transcript. For experiment adherence, the selected outbox intent id is only typed occurrence proof: the canonical experiment writer validates private delivery, the immutable support-series owner, and scheduled occurrence, derives one retry-stable event identity under the existing canonical write lock, and returns current progress. It does not re-read the current automation or hash mutable instructions, so a later edit, archival, or deletion changes future delivery but not what the member historically received.

### Provider-Neutral Wearable Sleep Pattern Read Model

Canonical `sleep_session` records preserve provider-declared `sleepType` (main, short, nap, or unknown) and optional `sleepState` (tentative or confirmed). Short sleep is not inferred to be a nap. Personal summaries and daily metric context retain both fields, including when reconstructed from cached provider summaries; short and tentative summaries carry low confidence with explicit qualifications. Shared sleep metrics retain the selected session qualifiers through the existing bounded delivery contract. A short or tentative session may be disclosed as partial evidence but does not close an overnight reporting gap; explicit naps remain excluded from shared nightly totals. Existing unclassified records remain readable. Recovering metadata that an older importer omitted requires canonical reimport, not a query-side duration heuristic.

`packages/query` derives one provider-neutral sleep-pattern summary from canonical wearable sleep evidence; it does not create a second persisted sleep owner. The default 28-day window reports coverage and missing dates without zero filling, excludes explicitly identified naps, short sessions, and tentative estimates from completed-night patterns, and retains legacy records with unknown sleep type under an explicit caveat instead of guessing from titles. Duplicate and overlapping windows are suppressed deterministically. Session duration uses elapsed UTC instants across DST, while bedtime, wake, and midpoint use each night's canonical IANA time zone or an explicit validated reporting-zone fallback; clock fields are omitted when neither exists. Per-field sample counts stay visible and variability is withheld below its minimum sample count.

The summary keeps total sleep distinct from session duration and leaves provider-reported awake minutes labeled as awake minutes rather than inferring WASO or awakening count. It surfaces provider and time-zone mixing, local-date mismatches, late-arriving records, nap-only dates, unknown legacy types, overlap suppression, latest sleep end and record time, latest-night age, and per-source staleness both relative to the newest provider and to the absolute as-of date. Assistant guidance must carry these caveats forward and must not turn missing or stale device coverage into a fact about how the member slept.

## Hosted Labs Discovery

`apps/web` is the sole credential, provider-egress, and normalization owner for
read-only Labs discovery. It reads `JUNCTION_API_KEY`, targets the fixed
production US Junction origin, and projects live provider-declared panels,
biomarkers, catalog prices, ZIP coverage, and patient service centers into the
strict `@murphai/hosted-execution/labs` contract. The signed hosted-runtime callback at
`POST /api/internal/hosted-execution/labs/tool` calls the stateless service;
it introduces no database, cache, sync job, search index, search
history, or ZIP persistence. Junction's catalog and location read APIs require
GET query parameters, so the Web owner sends the bounded catalog term or ZIP
only to the fixed Junction origin and never records or logs the full outbound
URL. The Cloudflare boundary remains a semantic POST body.

Cloudflare carries only an optional semantic Labs port over the existing signed
`web-control.worker` boundary. `packages/assistant-runtime` passes that port
into `packages/assistant-engine`, which registers the read-only `murph.labs`
dynamic tool only for a verified private direct turn when the capability is
present. Group and unverified contexts do not receive the tool. The assistant receives only bounded normalized facts with provider provenance and
check time; the provider credential, authorization header, raw body, and raw
error remain inside Web.

The experimental Labs browser page and browser API are retired. `/labs` redirects
to Home; private conversational discovery remains available. Ordering, payment,
booking, eligibility, requisitions, results, custom panels, and maps remain absent.
Provider amounts are catalog prices rather than quotes; a collection site is not
an appointment or proof that a selected offering can be collected there.
The behavior and deploy contract live in
`agent-docs/product-specs/labs-discovery.md`.

## Hosted Clinical Records

Web shares SMART discovery, exchange and member-locked persistence between browser intents and bearer-authenticated companion routes. App starts tag the random SMART state with the bridge name for routing after cleanup. The OAuth row retains the native or browser completion binding and supplies routing for earlier states. Web owns the companion source projection and capacity decision. The product contract lives in `agent-docs/product-specs/clinical-records-intake.md`.

Clinical enrichment reads and writes only `extraction-v4` under
`.runtime/operations/clinical-records/enrichment/`. Ordinary idle checkpoint
maintenance removes other `extraction-v*` directories within its existing
30-second storage-maintenance budget, checking cancellation between filesystem
operations. Interrupted cleanup resumes from remaining files on a later idle pass.
Cleanup resolves the enrichment root once, then joins literal on-disk entry names
to their absolute parent paths without vault-path normalization. It never follows
symlinks; links inside obsolete directories are unlinked as entries.
The current cache, `pending.json`, job records and retrieval checkpoints retain
their existing contents and retention. The clinical subtree remains portable and
non-rebuildable because accepted jobs and retrieval checkpoints are recovery
state; that classification does not require retaining superseded extraction
caches. Deploy only with v4-capable readers and writers; reverting this cleanup
on a v4-capable runner is safe, but deleted caches are not restored. Do not roll
back to a cleaner that normalizes on-disk entry names; retain this path handling
or disable obsolete-cache cleanup.

`apps/web` owns the Epic directory, browser connection, SMART authorization,
encrypted patient/token binding, retrieval generation, provider egress and
operational status. The existing records launcher still asks the member to
choose and authorize a hospital once. Every catalog query requests all available
history, subject to the hospital's actual grant and exposed data. Supporting
Binary read scope does not become another primary patient resource family.
The feature remains unlaunched; no preexisting import migration is required.

The credential-free runtime port uses signed read-run, fetch-page,
fetch-document and record-outcome callbacks. Cloudflare proves the active
member/attempt/lease fence. Web issues encrypted attachment tickets only from
patient-bound DocumentReference or DiagnosticReport pages; a ticket binds the
run/generation, exact parent revision and page digest, attachment position,
frozen query and same-base Binary URL (or a bounded DiagnosticReport
Media-to-Binary bridge). Provider credentials stay in Web and
redirects remain disabled. Postgres contains operational counters and encrypted
authority, never document bodies.

When assistant execution is blocked, clinical acquisition can run on the
model-free system-mailbox path. AI-allowed acquisition retains default ownership
and conversation-prefetch ordering; enrichment retains its independent AI gate.

The hosted runtime retrieves and imports one FHIR page with its attachments at
a time. Private portable clinical checkpoints retain the pending ticket,
accepted bytes, next cursor, predecessor manifest and cumulative saved counts.
Immutable batch manifests prove pagination against the previous saved raw
manifest and its actual outgoing page link. A batch never establishes
whole-family absence. Explicit versioned source retractions retain their normal
meaning. Earlier batches survive a later provider failure or authorization end.
The old one-run 32 MiB/5,000-resource snapshot cutoff is removed; each request,
page batch and parser remains bounded, and exhausted authorization or a safety
bound produces explicit incomplete coverage.

`packages/clinical-records` and `packages/importers` own attachment integrity,
parent binding and source-note mapping. `packages/vault-usecases` persists
untouched FHIR pages and original attachment bytes through canonical raw writes,
then applies validated clinical decisions. Explicit reviewed image omission is
the narrow exception owned by the Clinical Records Intake storage contract: a
canonical raw receipt preserves original identity and attests retained bytes.
Text, HTML and clinical XML retain
source meaning; PDFs reuse the public Poppler parser. Unreadable files remain
raw evidence. A parent with unresolved body parts remains incomplete, allowing
later same-revision recovery without a conflicting partial canonical note.
Web current-run authority is checked immediately before both raw persistence
and canonical mutation. Repeated authorization uses the same source/patient
binding and a new generation, with eight authorizations per source and twenty
sources per member. The detailed limits, official API registrations and launch
requirements are owned by `agent-docs/product-specs/clinical-records-intake.md`.

Each imported page batch containing downloaded documents or eligible retained
FHIR source notes admits a vault-owned
enrichment job and local `clinical-records.enrichment-requested` mailbox pointer
before advancing the retrieval checkpoint. The job scans only its own immutable
manifest, never predecessor batches. Its pending pointer supplies the next wake
through the existing `default_owned` execution path, including cold resume. Mailbox
serialization is scoped to the enrichment job: a pending extraction or retained
receipt for one job cannot block another job's prepared application. The
extractor and mailbox may have different durable queue orders; exact-job claims
and the existing canonical writer still own exclusion and mutation safety.

A detached controller runs up to sixteen extraction calls at once over document
pages and structured resources at or ahead of each pending job's cursor, in
queue order with each cursor first. Each call is one confined read-only model
pass covering labs, measurements and history, with a 120-second provider
timeout per page. Structured resources run GPT-6 Luna. Document pages run GPT-6.1 Terra
at low reasoning, on the Flex tier for a unit's first attempt and the standard
tier for a cursor retry, because Luna dropped and inverted document history
facts in live evaluation. Up to four consecutive first-attempt pages of one PDF
share a call, because its fixed instructions are most of a single page's input;
live Terra runs finished four dense pages and stopped early from six. Every
record names one supplied page, and the runtime splits a finished group into its
pages' cache entries, so cursor, cache, receipts and apply stay per page. A group
that reports blocked, reaches the record limit, fails or cannot render writes
nothing and its pages run alone for the rest of the invocation. Text and
rendered PDF/image pages are untrusted source evidence. Foreground replies can
proceed during extraction.
Planning reads job descriptions under the enrichment lock; attestation and
page counting run outside it, and the existing extraction-cache key is the
unit identity. A finished unit publishes in one short section: a
write-if-absent cache entry that its save reattests, its wake made due, and a
dirty notice. Its provider usage is recorded when the call ends, before that
section, with deterministic usage ids. A failure settles against the job only
while the job's cursor still points at that unit; a failed lookahead attempt
stays outside the cursor's three-attempt budget and is left for the cursor.
The job's apply wake is its only cursor owner: it settles holds and completion,
promotes cached units through the shared acceptance that also clears retry
state, and applies them one at a time, yielding between steps. A cursor waiting
for the cache keeps its retry delay; an interrupted drain stays due. A wake
held by an active claim when a result lands is delivered again once claims
settle.
A page's clinical change receipt digest binds its frozen proposal, so the
accepted job is committed through the canonical write log before that receipt.
Restore replays both in order and finishes an applied page through its saved
receipt without extracting it again; an operational record that a canonical
receipt binds always takes this path. A prepared cursor is never planned again,
even when its cache entry was lost with a snapshot.
A plain checkpoint does not abort provider calls. It holds publication from
checkpoint start until the commit, effect transfer and dirty reset finish, and
joins any section already running. Release, shutdown, owner handoff, abort and
fence loss abort and join every call; their queued results are dropped and
re-extracted later, which costs only those calls.
Owned extraction may defer an idle checkpoint for one fifteen-minute window.
Canonical receipts, which restore already replays from the receipt log, share
that window's checkpoint. Any durable effect, a follow-up checkpoint or receipt-
log capacity still voids it. Clinical apply yields for capacity at the log's
logical-entry and receipt-metadata budgets rather than its first compaction
boundary, because payload bytes are separate artifacts; a restored log of unknown
metadata size keeps the first boundary, as every other background owner does.
A job's runtime-local mailbox pointer with no outcome to publish is removed when
its final apply commits. Losing that removal only reruns the apply, which
finishes through its saved receipt, so a job end shares the window's checkpoint
instead of forcing two of its own. A pointer carrying a change-proof record keeps
the record-after-checkpoint path.
After a checkpoint, an invocation with owned, requested or due enrichment
continues it in this container while it progresses, with no time cap. Two
continuations in a row without a published result or committed apply hand off
to the durable successor. Another due wake runs here first through the same
foreground pass a restored successor would start with. A release decision
waits for planning in progress, so a quiet start never closes the extractor
mid-plan. Shutdown, owner handoff, abort, an exhausted mailbox import budget
(which could not admit member input) and a non-default processing mode keep the
checkpoint-only return.
A runner rollout sends SIGTERM and allows up to fifteen minutes before SIGKILL;
the runtime then publishes an immediate final checkpoint that includes every
saved cache entry and job cursor, aborts and joins its calls, and exits. Only
calls in flight are extracted again. After a hard kill, everything applied is
durable through the canonical write receipt log; unapplied cache entries are
re-extracted, and usage rows were already recorded per call.

Retained structured records use the same job after its attachments. The importer
selects only source notes it successfully mapped; deterministic results and
safety holds never enter this model lane. The host reattests the immutable page,
patient binding, unique resource identity and live facet-free parent revision.
One GPT-6 Luna turn at medium reasoning extracts all families for one resource,
with shell and dynamic tools disabled and the existing 120-second deadline.
The provider receives selected clinical text, excluding identifier fields,
patient routing references and revision metadata. Literal evidence and date
provenance are required before canonical apply. Native events with unsupported
dates stay held; typed source-fact notes retain an explicit null clinical date. Clinical assertion code/system pairs must exactly
match a source coding. Whole-page hashes attest storage while resource
hashes isolate caching and derived fact identity across records on the same page.

New enrichment jobs and newly frozen proposals use `murph.clinical-enrichment.v3`.
Readers still accept v1/v2 jobs and frozen legacy proposals. Older runtimes
cannot consume typed source-fact notes or v3 checkpoints, so upgrade readers
before enabling new writers and retain a v3-capable reader on rollback. No database or raw-manifest migration is required.

Before freezing proposals, extraction uses the shared date consistency check
with the vault timezone. An affected family gets one read-only, date-only
correction turn against the same bound source, capped at 30 seconds within the
existing page deadline. Correction is skipped unless its full 30-second budget
and the child's interrupt/stop cleanup budget plus five seconds to return remain.
The cleanup allowance derives from the existing child timeout constants.
Supported calendar-only dates stay
calendar dates without an invented time. Only invalid record indices can change,
and only their date fields. Valid siblings survive failed or unusable corrections; unresolved
dates remain held. Authority checks and cancellation also fence correction,
whose usage has a separate review-stage identity. Replay uses frozen results
without another correction call.

`@murphai/vault-usecases/clinical-enrichment` freezes validated proposals in
private operational state. A separate short `apply-clinical-enrichment` action
uses the canonical writer, attaches host-derived source identity and evidence,
requires an explicit document date with supporting excerpt or resolves a
source-based date against the attested parent, checks existing facts and reads
back accepted writes before advancing the page. Host-owned date provenance tags
and evidence travel with accepted records. Missing date provenance is held for
both fresh and previously frozen proposals. Document evidence must contain a
matching full date and no conflicting dates; valid siblings continue to import.
Extraction cache v4 binds original source identity, media type and parent
clinical-date context. Fresh extraction uses the verified retained-byte digest;
cached source-based proposals resolve against each current attested parent.
Derived records use the attested parent source identity, an extraction facet and
the parent revision. The existing writer index enforces parent revision guards
and retires older extraction facets when the authoritative parent changes.
Overlap and readback use the canonical vault timezone. The host attests the
exact FHIR parent and applies the shared document-status policy before extraction
and application. Lab publication requires a supported catalog identity/specimen
relationship; unresolved combinations remain explicit holds.
It performs no model call. Missing or unsupported documents before extraction,
exhausted document retries and ambiguous facts remain explicit holds while later
documents can progress. Invalid manifests or changed prepared sources fail closed.
Typed source facts live in the existing canonical note event's optional
`clinicalFact` field. It carries category, label, subject, statement, nullable
clinical date, optional scalar value/unit/status, exact coding pairs and bounded
qualifiers. Category tags and allowlisted private search terms support retrieval;
shared safe search retains its existing structured-payload exclusion. Query
projection v35 rebuilds the private index. Questionnaire answers, scores, family history, old orders, exam
findings and care plans remain source statements, not current diagnoses,
normalized measurements or doses taken. The host dates an undated note using
the parent clinical timestamp or stable source revision; its clinicalDate remains
null. Recapturing an unchanged revision cannot move that note to another day.
Explicit clinical dates need literal date evidence. FHIR coding namespaces must
match source pairs. Frozen proposals, source facets, corrections, query readback
and CLI imports use the existing event owner; no assessment side ledger is added.

Text documents use 12,000-code-point windows with 1,000-code-point overlap and
the existing durable page cursor. Window assignments are shell-free and cannot
reread the full document; the host attests original bytes. RTF visible text is
decoded without executing fields or embedded objects; unsupported encodings and
malformed groups remain held. The new RTF reader does not change deterministic
parent prose at an existing source revision. Embedded media not visually
reviewed and record-limit saturation remain explicit coverage holds, while
supported text facts can be saved. Text-window ordinals are not printed pages.

Enrichment does not establish complete chart coverage or overwrite structured
FHIR facts through a model decision.

Member-scoped hosted runner operations validate the existing active runtime write fence at the Cloudflare route that owns the read or effect. The fence binds the claimed member, attempt, and lease generation before private-content decryption, artifact access, signed web callbacks, or durable mutation. Runtime clients attach the current lease through their existing transport boundary; member-scoped identity and authority are never derived from Cloudflare container ids. The pre-binding container-fatal sink is the sole log-only exception.

## Hosted Computer Authentication

Computer handoff publication is one database-only transition at the Web store:
pause, first attachment and replacement acquire the existing member owner lock,
conditionally bind the run, insert its capability, and expire any displaced open
link in the same transaction. Provider inspection and token preparation stay
outside the transaction. A losing conditional write or failed insertion leaves
no new link and preserves the previous run/link pair. Checkpoint claims retain
their existing generation and stale-owner recovery rules.
The unused awaiting-message field is removed from the client schema and runtime;
its nullable physical column remains compatible with older deployed Web readers
until post-drain contract migration
`20261110231500_drop_computer_awaiting_message` removes it. This Web deployment
is the rollback floor after that cleanup; older Web requires re-expanding the
nullable column before it can read computer runs.

`apps/web` owns both Kernel login transports behind the existing durable
computer handoff. Managed-login continuation checks current AI usage before
claiming the handoff or starting new Kernel work. The agent selects `managed_login` for Kernel Hosted UI and a
durable profile/domain auth connection, or `login` for the existing Live View
takeover. Managed Auth connection ids and flow state remain Kernel-owned and
are rediscovered from the member's deterministic profile plus the
server-observed domain; Murph does not duplicate them in Postgres. A
checkpointing handoff serializes profile-writer transfer between the normal
task browser and the Managed Auth browser. Saved credentials, health checks,
and automatic reauthentication are enabled for managed connections, session
recording is disabled, and account deletion removes connections before the
profile. Kernel session identity authorizes Web-owned automation independently
of the optional Live View capability; an unapproved Live View origin blocks
human exposure, not automation. The Live View validator and CSP share one policy for
`*.kernel.sh` and `*.onkernel.com` on ports 443 and 8443. Direct handoff validates before link publication,
and Managed Auth validates only when converting to its Live View fallback.
Completing a direct Live View login leaves the
awaiting task browser as the sole profile writer so the public Done request can
return without waiting for profile checkpoint and replacement. Only a later conversation-authorized
resume may atomically claim the completed handoff as the sole `checkpointing`
provider owner. That owner stops the browser to save the profile, creates and
durably publishes its replacement, and atomically consumes the claim while
returning browser control to the assistant. An ambiguous failure retains the
claim for bounded stale-owner recovery; overlapping resumes cannot call Kernel.

## Native Conversation Polls

`murph.poll` is an attended current-conversation tool for hosted iMessage and
Telegram. Its public contract lives at `@murphai/hosted-execution/conversation-polls`;
the runtime injects a signed transport port and Web owns authorization and provider
effects in `apps/web/src/lib/hosted-polls`. Accepted mailbox input supplies the
channel and target; tool arguments cannot select another conversation or member.
Canonical routing, current runtime ownership and active access are checked before
an action. Creation rechecks route and access before claiming dispatch.

`HostedConversationPoll` owns encrypted definitions and provider receipts. Member
and conversation blind indexes scope reads; the Telegram poll ID is blind-indexed
for secret-verified poll webhooks. Definitions, routing coordinates and snapshots
are encrypted in the existing member private lane, and member deletion cascades
receipts. Provider calls and encryption stay outside short database transactions.
One creation per accepted input has a durable dispatch claim; replay returns its
receipt or an explicit unknown outcome without sending again. A lost response may
leave an unknown receipt. Create, list and read identify an unconfirmed poll
by its reference and question. List returns up to ten entries from the current
conversation per page, newest first, with a cursor ordered by creation time and
poll ID. Arbitrary provider IDs cannot select another poll. Read exposes
provider voter identities in pages of 50 with a continuation cursor; list keeps only summaries.

Linq uses its SDK's native poll create/read/vote methods. The question is a separate
idempotent text message, followed by an iMessage poll with public multiple-choice
voting. Anonymous iMessage requests fail before sending. Reads fetch current
counts, distinct total voters and voter handles from Linq. The vote action adds or
removes Murph's own line selection by a zero-based option index. Web resolves the
immutable option ID from a fresh conversation-bound provider read, rechecks live
route/access and egress policy, then submits one explicit add/remove request.
Multiple selections are independent. Vote submission returns provider acceptance,
not confirmed device delivery; ambiguous failures allow readback without automatic resubmission.
No local vote tally or additional persisted state is created. Telegram bots cannot
vote; Murph may state a preference without claiming a ballot or changing counts.
Deploy this Web consumer before runtimes producing vote requests, and retain it
while those runtimes remain active. Telegram uses
single-choice `sendPoll`, with `anonymous` defaulting to true; false creates named
voting. It stores aggregate `poll` updates and supports `stopPoll` with final
counts. Telegram reads return the last observed snapshot and timestamp; they cannot fetch a live tally. Duplicate/older
updates cannot overwrite newer or closed results. A bounded creation-binding race
returns a retryable webhook response, and a final binding lookup covers a receipt
committing between the initial and pending lookups.

Poll vote events can now enqueue one ordinary `assistant.notification.requested`
turn with the observed tally. Linq's signed `poll.vote.added` and
`poll.vote.removed` events bind through the blinded message key on new poll
receipts; fresh provider reads avoid replaying reordered vote deltas. Existing
unindexed Linq polls remain manually readable. Telegram's aggregate updates
supply its last observed tally; named answer events do not invent aggregate counts.
The checkpoint is a unique option above half the current electorate, everyone
having voted, or a closed Telegram poll with votes. Complete active Linq handles
exclude Murph and departed voters from quorum calculation. Telegram uses current
chat member count minus this bot, conservatively including any other bots; an
unknown roster cannot establish majority or full turnout. Multiple-answer polls
can have several popular options, and a checkpoint never closes a poll.

`resultNotifiedAt` on the poll and its prepared encrypted mailbox notification
commit in one short transaction after current access and bound thread authority
checks. Provider/crypto work occurs outside that transaction. A compare-and-swap
on the observed receipt rejects stale notification preparation. The permanent
one-shot claim prevents later vote changes or webhook replays from producing
another announcement; webhook retry recovers a failed signal to an unconsumed
mailbox item. Existing mailbox and outbox idempotency own delivery. The assistant
receives bounded tally context without voter identities and may stay quiet when
the group already settled or moved on. Counts describe an observation, not an
immutable outcome or authority for downstream actions.

Named Telegram `poll_answer` updates belong to `HostedConversationPollVote`, one
encrypted receipt per blinded voter and poll. Its own update ID guards changes and
retractions independently of the aggregate tally or other voters. Retractions
retain a tombstone; late answers may still arrive after close. Identities and
selections are encrypted with vote-specific AAD in the member private lane;
member deletion cascades through the poll. Reads fetch at most 51 rows and batch
decrypt a page of 50 using the existing secure-box owner. Telegram identities are
received updates, not a guaranteed complete voter census. Anonymous polls never
store or return voter answers. A chat identity is returned as a chat, not resolved
to a hidden person.

The system prompt admits proactive polls only with the native tool available.
Use concrete shared decisions on an open conversational floor; preserve direct
answers, delegated judgment, settled decisions and human-owned exchanges. Polls
record preferences without authorizing bookings or other downstream effects.
Murph may join a poll with its own preference, a joke or a tie-breaker when it
fits, without an explicit invitation; this does not require voting in every poll.
Before current tallies, voter claims or participation nudges in an attended turn,
Murph refreshes the poll instead of reusing earlier prose. Incomplete voter pages
do not establish nonparticipation. Multiple selections remain one participant;
voting and acknowledging a vote do not establish completion of the chosen activity.

Deploy the additive poll migration, then Web, then the runtime tool. Existing
runtimes remain compatible. Keep Web's poll callback while new runtimes exist;
keep Telegram poll webhook consumption while open polls exist. Ensure a manually
restricted Telegram webhook `allowed_updates` includes both `poll` and
`poll_answer`. Default Telegram updates include both. After rollout, create/read a synthetic poll on each channel
and vote/read/close on Telegram. Apply the additive result-notification migration
before Web. Existing runtime notification consumers accept its unchanged envelope;
there is no new wake kind or runtime protocol. Retain the column and webhook
handlers while tracked polls remain. Linq subscriptions must use version
`2026-02-03` and include `poll.vote.added` and `poll.vote.removed`. Verify early
votes stay quiet and one threshold crossing wakes the originating conversation;
replayed votes must not produce a second announcement.

## Hosted Phone Calls

Explicit private phone-call reminders reuse canonical automations. Their saved
instructions carry the member-approved destination, call goal and disclosure
bounds; the private Linq or Telegram route carries status and results rather
than restricting the action to a message. Due turns use the existing exact
occurrence phone-call authority and occurrence request key, with no fresh input
or extra consent turn. A wearable-sync automation has the same authority once
the live route proves its run private: the request key hashes the child job's
persisted event key rather than a clock time, so a retry repeats no call, and
the cron owner revalidates the parent automation before every provider, tool,
delivery, and commit step. Direct Linq imports retain the authenticated sender handle in existing source
metadata. Private message prompts omit the sender handle; the deferred
`get_sender_contact` tool reads only the latest current accepted private Linq
input when needed, using the existing invocation scope and input store. No
contact cache, seen-once state, provider request, or database query is added. Email handles and opaque identifiers are not phone numbers.
Unknown destinations are resolved before saving; scheduled
group and email turns remain ineligible. Input-event replay tolerates the new
sender field only when an existing private Linq event omitted it; the original
stored event and all other immutable checks are preserved. Pending attachment
retries therefore survive an upgrade. Once enriched events are persisted,
rollbacks must retain this compatibility reader and the enriched importer until
those pending events settle; reverting only call guidance remains safe.

Outbound hosted phone calls are a web-owned Retell side effect reached through
one bounded hosted runtime port. New reservations check current AI usage after
product admission and request-key replay detection, before creating a call or
starting the provider. Existing calls retain their replay/reconciliation path. The assistant may expose
`murph.create_phone_call` only when a hosted phone-call port is present, and
the tool accepts only a compact call brief with an E.164 destination, explicit
goal, timezone, success criteria, and user-approved shareable facts. Cloudflare
may call only the signed `web-control.worker` callback for
`POST /api/internal/phone-calls` with the active runtime write fence; Retell API
keys, from numbers, and agent ids/versions remain in `apps/web` env and never
enter runner env, prompts, diagnostics, or workspace state. Web resolves the
verified hosted member number once per new direct start, outside transactions, to classify the callee as `member` only on a normalized E.164 match;
group/thread-container calls are always `third_party`. Retell receives that server-owned
`call_audience` on every call. The same lookup supplies the transfer number only when
the brief allows a live transfer. Replay and reconciliation never recreate provider
calls, so the audience remains transient. `apps/web` stores one member-bound
`HostedPhoneCall` row per real call for request-key idempotency, provider call id, status, bounded call brief,
and final analysis. A direct Linq or Telegram call also stores only the bounded
initiating channel enum, never a phone number or thread identifier. Web resolves
that exact current direct route before provider dispatch and resolves the same
channel again immediately before entering the provider. Exact request-key
replays read the durable call before mutable route admission, so route removal
cannot turn an already-started call into a definitive no-call result. When the
asynchronous result is ready, Web binds the current direct thread as egress
authority on the queued notification; provider entry revalidates that authority
so a later route removal or rebind cannot disclose the result to a stale chat.
The existing phone-call reconciliation workflow keeps an analyzed result
pending until its deduped mailbox notification is durable, and a restored direct
route signals the newest affected call without falling back to another surface.
Its deterministic hook is a best-effort fast path; durable timers on that same
Workflow re-derive an accepted pending result from `HostedPhoneCall` if the
signal is dropped.
Group calls keep the
channel null and continue to use their durable thread-container authority.
Request-key replay compares the stored channel exactly, including legacy null,
so a retry cannot change the eventual result audience. Briefs and results are
encrypted before persistence with the
control-domain hosted secure-box lane and AAD bound to the member, table, row,
field, and scope; only provider/status/timestamp identifiers remain operational
metadata. During account deletion, the member is suspended before `apps/web`
processes a bounded batch containing every durable Retell provider call id,
stops active calls, and deletes each provider object before clearing its local
id. The `HostedPhoneCall` row remains the retry owner on any ambiguous provider
or local-write failure, and the destructive account transaction fails closed
while any provider id or active unbound reservation remains. Phone readers use only
ciphertext, with a required nonempty encrypted brief and an optional encrypted
result until analysis is available. A validated predeploy guard rejects retained
plaintext and missing brief ciphertext. Physical legacy columns remain until the
separate held contract removal follows encrypted-only reader deployment and the
complete drain of older functions and deployment-pinned phone-call Workflows.
Retell reaches `apps/web` only through signed raw-body
function/webhook routes for `ask_murph`, `call_ended`, and `call_analyzed`;
Murph does not persist raw Retell transcripts, request bodies, recordings, or
call audio.

## Hosted Account Deletion

Before canonical member removal, `apps/web` inserts one foreign-key-free,
KMS-encrypted external-cleanup receipt in the same transaction. The receipt is
the sole post-delete owner of the minimal Cloudflare runtime and Stripe customer
identifiers; target completion is independent, retries use the
existing retention sweep, and terminal convergence deletes the receipt.
The account-deletion endpoint authenticates the same encrypted browser session
but admits its suspended owner, so a provider failure can be retried with the
existing session. This exception grants only deletion; ordinary session reads,
runtime access, and transaction-time session guards still reject suspension.
Revoked or expired sessions never qualify. For member-requested deletions, the
suspension transaction also records the confirmed owner and next retry time.
External retention claims one due request at a time and runs the same deletion
service. Deleting the member removes the request by cascade. Operator canary
resets use their own retention policy and never enqueue this member operation.
Game history beyond one page commits in separate transactions under the suspension
fence; a request stops after 20 partial pages with a retryable error. The endpoint
reports every server failure as retryable, and the delete dialog stays open for any
retryable answer because a suspended account cannot reload Settings. A refusal, a
lost session or an unknown outcome still reloads. Keys remain until the final
transaction applies the last page and proves no dependency remains.

Account deletion first locks and suspends the owner plus every owned thread
container, and every relationship writer that can add a runtime, Stripe, or Family
target shares that member lock and rejects suspended owners. The final
deletion transaction locks its exact sorted hosted-group set before Family and
deletion-member rows, then rejects any target-set change before persisting the
receipt or deleting local rows. Group-offer acceptance uses that same
group-before-member order; a Telegram tap revalidates its mutable actor binding
after those canonical locks and before accepted side effects or commit, so a
concurrent relink rolls the grant back atomically. Both the initial lookup and
the locked revalidation use the existing blind-index core projection, so they
do not decrypt private routing state or call KMS while the transaction holds
group and member locks. Provider retirement requires every historical provider
deletion obligation to converge before its identity lookup columns are removed;
see `docs/hosted-auth-migration.md`.

Immediate provider attempts share one five-second abortable deadline. Retention
attempts share one fifteen-second abortable deadline, use bounded four-receipt
concurrency, and delete Cloudflare runtime targets through a four-worker pool.
Cloudflare authorization acquisition and provider fetches are inside the
deadline; queued targets are left for the next retry after it expires.

Cloudflare completion requires an explicit `deleteAllCompleted` result in
addition to alarm, SQL-state, and R2 completion. A legacy Worker response
without that capability remains pending. Deploy Cloudflare before web and keep
the capability-bearing Worker as the rollback floor once web can create these
receipts; the database migration must precede the web deploy.

## Hosted Assistant Personalization

`apps/web` remains the canonical projection and mutation owner for hosted persona,
tone, voice, model, and reasoning preferences; canonical persona, tone, voice, and personality
truth converges into the current runtime's `bank/preferences.json`. The
assistant-accessible `murph.personalization` tool
reads model availability as context but mutates only the main and optional
supporting persona, tone, and voice through one
active-runtime-write-fenced, runtime-bound, signed `web-control.worker` callback
with strict read/update contracts. The
validated fence identity is the only member identity forwarded and signed for
the web callback: it is the person member in a direct runtime and the synthetic
thread-container member in a hosted group runtime. No participant identity or
model-selected target crosses this boundary. New `conversation.message` mailbox rows also store a nullable
server-keyed lookup of their existing deterministic assistant input id; the raw
id is not persisted there, and this adds no mailbox wire, `sourceRef`, or
event-id field. For a conversation update, the model selects the exact
`message_ref` of the accepted message requesting those changes. Both prompt
paths expose validated opaque input IDs on every transport, including SMS, RCS,
and authorized email; source identity does not grant native reply or reaction
capability, which retains its separate route validation. The runtime
validates that ref against the current accepted-input scope and forwards it as
the existing `assistantInputId` authority, without adding a wire field.
An omitted ref is unambiguous only with one accepted input; multi-input turns
fail closed instead of borrowing the terminal input's chronology. Changes
requested by different messages use separate calls. Initial and live admission
share this rule; reads, local style writes, and exact scheduled occurrences
retain their own authority paths. The accepted inputs remain one
conversation-lane-successor direct-conversation actor/reply-anchor batch with
increasing causal order or one authenticated non-direct group-room batch.
Inside the mutation transaction, web resolves the
callback member plus a keyed lookup of that id to one live conversation-lane
`conversation.message` row and uses the row's canonical causal sequence.
Missing, legacy, mismatched, or ambiguous identity fails closed with no numeric
sequence fallback. A person-runtime mutation additionally requires that exact
input to be a direct conversation wake; explicitly authorized direct email is
accepted, while non-direct Linq or email fails closed. A synthetic
thread-container mutation requires that exact input to be a non-direct Linq
wake whose current route authority is still bound to the same container; group
email and stale, direct, missing, or cross-room authority fail closed. Persona,
tone, and voice changes continue to
append the existing `member.preferences.updated` mailbox event inside the web
transaction and converge into canonical vault preferences through normal
runtime handling. Personal Settings projects the canonical combined persona ID
and reuses the onboarding selector for a persona-only save. It derives displayed
tone and voice through the same effective-style resolver used by runtime
planning, labels each as an explicit override or personality default, and opens
the existing editors on that effective value without writing derived defaults
to storage. The existing
browser Style levels editor continues to project and update Humor, Push, and
Detail independently; Unhinged remains conversational-only. Hosted
`murph.assistant_style` set/reset operations use a
separate strict personality action on that same signed, input-bound callback;
local mode continues to mutate the canonical vault directly. Web resolves the
accepted input's causal sequence inside the transaction, applies Humor, Push,
Detail, and the conversational-only Unhinged dial independently against nullable
per-dial projection watermarks, and
atomically updates the display projection plus watermark. When at least one
requested dial applies, it also appends a sparse
`member.preferences.updated` event with `causalOrigin: "turn"` and the original
intent sequence. The display projection retains that source sequence while the
runtime applies the approved sparse event by its own mailbox append sequence. A
newer source advances that dial's watermark even
when its visible value is unchanged; an older sequence is a field-local stale
no-op; replaying the same deterministic command identity is idempotent; and a
distinct command at the same accepted-input sequence is applied in command order.
The runtime uses Web's requested effective results as an invocation-only
overlay, while `show` still begins from canonical vault state; the mailbox event
remains the only durable path into `bank/preferences.json`.

Authenticated hosted Linq group turns register the same `murph.personalization`
and `murph.assistant_style` tools against the room runtime. The container's
`HostedMember` projection fields and canonical room vault therefore own Tone,
Voice, Main Personality, Supporting Personality, Humor, Push, Detail, and
Unhinged for that group. Saved room tone and personality
enter later attended and scheduled hosted group turns, and saved room voice
enters later generated voice
output. They never read, inherit, or mutate a speaker's private Murph
preferences. Group email may apply the room's already saved style but cannot
mutate it. Group provider and reasoning controls remain unavailable. The
separate room-scoped `murph.assistant_configuration` contract may read or change
only the synthetic room member's model from an authenticated, accepted Linq or
Telegram group turn; it never reads or changes a participant's private
configuration.

Persistent core-reply model and reasoning
changes remain exclusively owned by `murph.assistant_configuration`. A model
named only for one bounded delegated task stays invocation-local on Codex's
native `spawn_agent.model` field and never mutates that saved configuration.
Web exposes the native field only when its existing assistant-configuration
resolution confirms that the current managed runtime is authorized for the
full product-model catalog; missing authority fails closed.
The standard runner catalog contains GPT-6.1 Terra, GPT-6.2 Sol and GPT-6 Luna.
Codex 0.173.0 bundles the product models. The pinned
`apps/cloudflare/codex-model-catalog.6.2.json` supplies the official refreshed
Sol and Astra entries. The image omits their experimental literature-search
command so Codex generates the standalone `web.run` schema accepted by the
provider. Standard web search remains available. The image validates its exact model set and keeps Sol
and Astra at 272K context for turn-level usage accounting. Terra retains 500K.
Web separately derives Astra authority from the canonical available models
and managed OpenAI provider; only an explicitly authorized workspace selects the
expanded image-owned Astra catalog. Missing authority retains the three-model
catalog, preserving Edge and group delegation while Codex's native validation
rejects Astra before a provider request. Catalog selection changes the native
launch key, so a warm process cannot retain an earlier catalog after access changes.
Those entries force mixed Code Mode so the code executor and native
`tool_search` remain available together; individual dynamic-tool
`deferLoading` values still decide which schemas stay out of the initial
model-visible surface. Code-only `ALL_TOOLS` contains generated input declarations. Automation uses
its complete canonical runtime schema directly, with self-contained action
branches, so native discovery and generated declarations retain required fields
such as `expectedUpdatedAt`. Codex may still shorten large nested types; the
complete JSON supplement remains necessary. Do not factor branch
properties into sibling definitions: Codex's converter does not recombine them.
The existing canonical-schema supplement preserves descriptions and constraints
that generated TypeScript cannot express. Missing edit versions return the normal
validation details plus an inspect-and-copy repair instruction; runtime version
checks remain authoritative.
The runtime may request an update only from eligible user input in the active
bounded exact-successor provider batch and
forwards only that batch's terminal input id; inside the mutation transaction,
web binds that input id to the callback member and one live conversation
mailbox row before re-deriving access and Sol eligibility. A confirmed change
applies to the next separately accepted provider turn, including a follow-up in
the same active invocation, without passkey approval, a mailbox event, or a
vault copy. The running turn keeps its starting target. Murph preserves the
same provider-native Codex thread and sends both the selected model and
reasoning effort on that next turn's `turn/start`, matching Codex's native
model-switch lifecycle instead of rebuilding context from a fresh thread.
Only the authoritative
web response updates an ephemeral invocation-local projection; web remains the
sole durable owner, and a later invocation rereads the preference there.
For a synthetic thread-container member, the same input-bound path accepts
model changes only. Null selects GPT-6.2 Sol; explicit Terra, Luna, or supported
Sol choices use the member's existing nullable model field. Provider and reasoning stay fixed to OpenAI and `low`; no participant
identity, raw plan state, or private preference enters the room prompt. Group
Sol is available without a subscription; the personal Sol entitlement does not
apply to rooms.
Idle maintenance attributes compaction usage to the model actually bound to the
warm thread, not a future preference, and skips provider work when that model
cannot be priced. On fresh threads, pinned Codex raw completion notifications
provide exact idle-compaction token buckets, deduplicated by provider response
identity in the existing usage ledger. A successful compaction without usable
raw evidence retains the explicit context-size estimate; cold-resumed threads
cannot opt into raw events in Codex 0.151.0. Measured responses remain billable
when the encompassing compaction fails. Raw provider content is excluded from
persisted turn events and stdout. Automatic compaction accounting is unchanged.
The
runtime and web control plane
accept only the input-bound update shape; approval-shaped configuration
callbacks are rejected. The personalization response
returns only the effective enum values (normalizing absent stored style to the
shared `formal`/`upbeat` presentation defaults), read-only model availability,
and truthful saved/unchanged state so the assistant can confirm what actually
happened. The personality response additionally reports each requested dial as
saved, unchanged, or superseded so a delayed callback cannot echo stale intent.
No vault-only setter or second personalization store exists for hosted writes.
Personal Settings remains a fallback for a person's direct Murph only; it is
never presented as a way to configure a group room.

Conversational subscription changes use a separate input-bound capability from
the read-only `murph.plan_usage` projection. The projection keeps its
thresholded `recommendedAction` separate from an opt-in
`subscriptionActionQuote`: the recommendation is advice based on usage, while
the quote is current server-owned terms for an explicit member request and is
neither a recommendation nor consent. Callers that send the original empty
request receive the original response shape with the quote field omitted.
Assistant runtime advertises
`murph.subscription` only for a private personal turn with current accepted
member input, and it attaches that accepted input id rather than accepting one
from the model. Cloudflare carries the bounded action over its signed
`web-control.worker` transport without Stripe credentials or billing truth.
Web binds the input to the callback member and a live conversation message,
then atomically claims the first subscription action on that existing mailbox
row. The claim is bounded by mailbox retention: an exact retry may continue,
while a different action for the same input fails closed. This proves current
authority and provenance but not the meaning of the member's text. Assistant
policy requires the explicit exact choice. Web then re-derives current
eligibility and delegates only continue-Pulse,
start-Pulse-now, or upgrade-to-Edge choices to the existing billing services.
Pulse activation keeps its existing Stripe-hosted invoice or Customer Portal
handoff when payment is required. Immediate paid-plan upgrades create a
Customer Portal `subscription_update_confirm` flow for the exact owned
Subscription Item and allowlisted target Price. Stripe owns proration display,
payment collection, payment-method recovery, and authentication before
redirecting to Settings; Stripe webhooks remain the only normal owner that
projects the applied plan into Postgres. The existing Settings authentication
handoff preserves only the allowlisted direct-plan completion or cancellation
return marker when Stripe opens outside the member's signed-in browser; it does
not read billing truth before sign-in, and cancellation is stripped after the
authenticated return. Retired hosted-AI metered items must be
removed by the guarded operator migration before this one-item Portal flow is
enabled. This path adds no subscription table,
scheduler, trial-ending webhook, custom checkout, App Clip, or automatic model
change.

## Module Map

Only four packages are published to npm: `@murphai/contracts`, `@murphai/hosted-execution`, `@murphai/gateway-core`, and `@murphai/murph`. All other `packages/*` entries remain workspace-private owner packages. When a public package still needs one of those private workspace packages at runtime, the release flow bundles that private dependency into the public tarball instead of publishing it as a standalone npm package.

## Package Boundary Rules

- Treat each workspace package `package.json` as a small public contract, not as a mirror of the internal file tree.
- Keep `exports` narrow and semantic. Prefer a few intentional entrypoints such as `"."`, `./runtime`, `./helpers`, or another owner-level seam over file-shaped paths like `./usecases/foo` or `./assistant/bar`.
- If a package starts needing many unrelated subpath exports, split ownership into a new package or a clearer owner surface instead of growing a long `exports` list.
- Compatibility shims are temporary migration tools only. Hard-cut them once callers move, and do not leave pass-through files or re-exports around as permanent API.
- Do not re-export another package's broad surface just to make imports shorter. Callers should depend on the real owner package when that owner already exists.
- Keep root barrels and public entrypoints behavior-oriented. Internal helper modules, test-only seams, and source-layout details should stay private unless there is a deliberate owner-level reason to publish them.
- When tightening a package boundary, update the matching package-shape or boundary guard tests in the same change so future drift fails mechanically instead of relying on memory.

- `packages/contracts`: canonical Zod contracts, shared event-envelope/lifecycle parse and revision-collapse helpers, TypeScript types, generated JSON Schema artifacts, the canonical static lookup-ID family catalog/classifiers consumed by query and vault-usecases, and the shared vault-family registry/layout/query-source metadata consumed by core, query, and inboxd
- `packages/clinical-records`: workspace-private pure Clinical Records Intake contract owner for raw FHIR retrieval manifests, explicit completed-resource-family declarations, canonical FHIR base/patient/page hashing helpers, facet-free resource-level FHIR external references, and one-decision-per-resource `upsert | retract | review` import plans; it does not own OAuth, provider credentials, raw-file writes, assistant behavior, or canonical vault mutation
- `packages/hosted-execution`: shared hosted control-plane contracts, HMAC signing/verification helpers, vendor-neutral env readers, route builders, computer-use request schemas, phone-call start contracts, and side-effect codecs; it no longer owns Cloudflare worker-host topology or proxy-client inference, and app-local adapters now own deployment-specific transport, hostname, and token policy
- `cobuildwithus/murph-cloud` (private external owner): owns the hosted Temporal worker, Workflows, Activities, Schedule/client helpers, production bundle, replay gates, live Current/Ramping reader discovery and attestation, and Render deployment. Public Murph contains only shared cross-repository wire contracts, Web signaling/status adapters, the hosted-local external-worker seam, and the trusted exact-private-main controller that translates private reader attestation over bounded public-produced fixtures into one public required status; it must not contain a Temporal worker implementation, production bundle, or private reader policy. Private CI never checks out or imports public pull-request candidate code for Temporal compatibility: the protected pull-request gate is fixture-only. Exact released integration is a separate private mode that may check out only resolved public `main`, selects the canonical foreground-priority lane with standby allocation enabled, and emits a receipt bound to both main SHAs, that lane, and the public protected environment's expected production Temporal target digest for the existing Web production Deployment Check. Hosted-local Temporal requires `MURPH_DEV_TEMPORAL_WORKER_PACKAGE_DIR` to select the private package, or it must be disabled explicitly. Temporal workflow state must not store raw webhook payloads, mailbox bodies, prompts, transcripts, provider responses, provider tokens, dirty resource bodies, or workspace snapshot contents.
- `packages/runtime-state`: workspace-private shared hosted email/env/loopback/id helpers plus pure hosted bundle identity types/equality on the root package, a worker-safe `@murphai/runtime-state/assistant-generated-deliveries` exact-ref contract, an explicit `@murphai/runtime-state/node` subpath for hosted bundle codec/materialization, an explicit `@murphai/runtime-state/node/assistant-state-fs` subpath for assistant runtime-state write/audit/repair permission policy, explicit `.runtime` taxonomy/path resolution (`operations` vs `projections` vs `cache/tmp`), assistant runtime path/security helpers, versioned JSON helpers, and SQLite-backed Node-only migration seams
- `packages/core`: workspace-private canonical mutation owner for live local-vault evolution, with current-format canonical reads/writes failing closed on non-current `formatVersion` values; it also owns the shared raw-attachment staging/manifests and canonical event attachment metadata used by document, meal, workout, and measurement writes, the dedicated `addActivitySession` and `addBodyMeasurement` seams for workout-session and body-measurement persistence, provider-agnostic wearable storage repair primitives for proven legacy/debug telemetry bloat, the verified raw-to-gzip transition and streaming gzip read/amendment path for closed monthly integration-ingest shards, the bounded dual-format read plus streaming archive and atomic amendment path for lossless closed monthly event-ledger gzip shards, and the shared event-spine envelope assembly used by generic events and health-event writes over the single `ledger/events` seam. Hosted idle maintenance activates event archive creation only after the reader-compatible release has drained; the current UTC month stays plain. Public bulk event import accepts legacy payload batches plus explicit upsert/retract decision batches and reconciles strict ISO `externalRef.version` values monotonically at that owner: it orders same-identity decisions by source revision within a batch, ignores retrieval-local provenance for source-semantically equal replay, rejects equal-version conflicts, supersedes newer same-kind values, tombstones and replaces newer kind changes, and tombstones newer retractions. Core also owns bounded raw-reference lookup, using a fixed number of event-shard passes per lookup set so compatibility resolution does not become one ledger walk per imported row. An unseen retraction is persisted as an invisible deleted source marker in the same event ledger, preventing stale resurrection without a parallel watermark store. Blood tests stay canonical `kind: "test"` records behind a projected user-facing view.
- `packages/importers`: workspace-private ingestion adapters that parse external files or provider API snapshots, normalize them behind registry-based adapters, and delegate all writes to core. It owns the bounded, non-writing workout CSV planner, including explicit Strong/Hevy dialect selection, exact-signature/provider-marker inference, fail-closed shared-header and provider-conflict handling, vault-timezone normalization, explicit unit gates, aggregate repair/omission reporting, provider-neutral privacy-safe source-session keys for snapshot overlap, and provider-scoped public source identities. The clinical FHIR adapter validates each raw page exactly once for file integrity, declared resource family, manifest patient plus FHIR-base binding, same-base root-reachable pagination, and FHIR modifier semantics before emitting one upsert, retract, or review decision per resource
- `packages/device-syncd`: workspace-private hosted device ingestion, OAuth/webhook and reconciliation owner. Web owns connection authority; the runner uses finite scheduler/worker passes and SQLite execution state. The local daemon, HTTP listener and launcher are retired. Shared public ingress, provider registry, Junction adapters, companion ingestion, importer/core writes and source availability types remain.
- `packages/messaging-ingress`: workspace-private shared stateless messaging-provider ingress package that owns provider webhook parsing/verification, target grammar, supported-message extraction, summary helpers, and sparse raw minimization for transports such as Telegram and Linq without taking on polling drivers, hosted policy, or runtime persistence
- `packages/inboxd`: workspace-private inbox capture ingestion/runtime package that owns the first-class append-only inbox-capture and inbox-attachment-retention ledgers, raw inbox attachment bytes, and bounded text projection while keeping inbox-only cursors, source-specific checkpoints, capture indexes, and audio/video transcription job state in a rebuildable local SQLite projection under `.runtime/projections/inboxd.sqlite`. The current inbox-capture v2 ledger record is the sole committed metadata owner; new captures do not retain a duplicate raw envelope. Message text is bounded to 20,000 characters inline and 64 MiB total; a longer body is one immutable hash/size-verified content artifact under the capture's raw directory, so routine ledger scans do not reread sender-controlled historical bodies. The explicit repair path can prove a legacy envelope equivalent, write any required text content, append its v2 replacement, and receipt-guard delete it atomically. Static hosted callers consume the narrow `@murphai/inboxd/retention` and `@murphai/inboxd/checkpoint` entrypoints so capture persistence remains outside the runner's pre-listen bundle closure. Image attachment bytes are normalized before canonical inbox storage so downstream assistant evidence refs see the bounded canonical image rather than the connector-original image bytes; image inputs that cannot be normalized to an allowed static raster WebP are left unstored. Raw inbox image bytes expire after 90 days, video bytes after 30 days, and audio bytes after 14 days unless protected by active work or explicit durable save/pin evidence. Hosted snapshots externalize image/video bytes into owner-scoped hosted media references before excluding them from the archive, so cold restores carry metadata and selected consumers fetch only the requested media object. Expiration preserves attachment descriptors and parser derivatives through `ledger/inbox-attachment-retention/**` and projects `retention_expired` to readers instead of treating missing bytes as corruption. Canonical inbox raw metadata also drops size-like provider fields so original attachment or raw-message byte sizes do not survive in the ledger. Inbox is a projection/enrichment surface for search, display, audio/video transcript evidence, raw attachment paths, and debugging context; Codex admission does not stage hidden runtime-only inbox rows. It consumes `@murphai/messaging-ingress` for stateless Telegram/Linq ingress semantics while continuing to own capture persistence and generic parsed-email normalization for hosted ingress
  The media pass may preserve parser evidence temporarily, but unpromoted inbound message content has one inclusive receipt-plus-30-day maximum. The content pass clears capture text/raw fields, out-of-line text, parser bundles, and SQLite/FTS content, and redacts paired legacy/current records after the envelope migrator proves equivalence. Active pending work cannot extend that deadline.
- `packages/parsers`: workspace-private local-first audio/video attachment transcription (local whisper.cpp when installed, plus a config-driven remote transcription HTTP provider used by hosted execution), parser-service helpers, parser-owned runtime/store contracts for media transcription, and one versioned `result.json` bundle per derived attempt under `derived/inbox/**`; it also owns the strict bundle decoder and explicit legacy-attempt compactor, and does not depend upward on `@murphai/inboxd`
- `packages/query`: workspace-private read helpers, export-pack generation, query-local event display-identity derivation, the semantic wearable day-summary and provider-neutral sleep-pattern read models over imported device evidence, and the rebuildable local query projection over canonical vault data under `.runtime/projections/query-{entities,metrics,wearables}.sqlite` that now backs both `readVault()` and lexical search. Projection rebuilds capture the source manifest and canonical files, then publish SQLite under core's existing cross-process canonical write lock, so concurrent imports and rollbacks cannot expose an uncommitted snapshot. Fresh projection reads keep the ordinary manifest/status path. Projection generation 32 shares identical compact metric payloads through integer references within each atomic publication; metric reads join them in the existing indexed query, and publication builds both tables in one section file. Generation 34 likewise shares wearable JSON field-name dictionaries, replaces them with the wearable rows atomically, and reads both from one immutable file handle. Version 39 writes one new file per requested stale section, closes it and renames it over the published file under the existing writer lock. Builds use an in-memory journal and 8192-byte pages. Each file carries its own `source_manifest` certificate; readers retain a complete generation across rename. Explicit search integer rowids preserve FTS references. It retains sleep qualifiers and the prior query visibility rules: it reads event shards through core's logical dual-format source, omits canonical audit rows from ordinary entity/search/FTS copies, and drops four proven-unused entity/metric-source indexes; explicit audit commands, stats, and exports continue to read canonical audit JSONL. It also owns stable reference-graph readers for `bank/library/**`, pure parser/search/index helpers for derived knowledge pages under `derived/knowledge/**`, and read-side adapters that consume shared MetricPoint contracts from `@murphai/health-metrics` plus shared health registry projection metadata, event lifecycle/revision collapse helpers, and static lookup-ID family classification from `@murphai/contracts` instead of maintaining duplicate query-local copies. Experiment analysis captures one snapshot under core's reentrant write lock through `readExperimentQuerySource()`. When both entity and metric sections are fresh it reads projected entities and pins the corresponding immutable metric file for indexed queries until the caller closes the snapshot. Otherwise it reads canonical sources with audits excluded and derives metrics lazily for that request. The direct reader retains default entity visibility, metric filter/order/limit behavior, and stored metric provenance projection; subsequent requests reread canonical corrections and deletions. Experiment progress-card sentiment accepts an injected snapshot of canonical biomarker desired directions and keeps that health interpretation separate from experiment-hypothesis agreement.
  Wearable source-health reads independently certify and reuse the existing
  wearable SQLite rows through `query_meta.source_manifest`. Stale
  reads publish only wearable rows and their exact canonical manifest atomically
  under the same lock; global tables and freshness remain untouched. Full
  non-forced publications reuse already-current wearable files; explicit full
  rebuilds replace all three. Other-version or unreadable sections are rebuilt
  independently; legacy shared-store filenames are ignored and left alone. See `packages/query/README.md` for ownership and freshness details.
- `packages/health-metrics`: workspace-private neutral MetricPoint contract owner for health metric definitions, source metadata, unit normalization, display formatting, and selection policy reused by query projections and browser-vault exports
- `packages/vault-usecases`: workspace-private CLI/headless vault usecase orchestration owner over `packages/core`, `packages/importers`, and `packages/query`. It owns command-shaped service interfaces, shared CLI-style input normalization, lazy runtime loaders, assistant-safe vault path helpers, the narrow manifest-receipt/removal seam for derived export packs, and the neutral `@murphai/vault-usecases/vault-services` factory used by CLI, assistant, hosted runtime, and inbox-service callers that need one composed vault service surface without importing owner internals. For workout CSVs it composes the importer plan with bounded source-independent raw-manifest verification and one attached-event lookup, reconciles provider-neutral session overlap across refreshed snapshots, preserves authoritative external references, and patches correction-owned fields onto the latest canonical events instead of rebuilding them from CSV. It runs one core batch preview, reuses exact raw evidence, stores immutable raw data only for a new valid snapshot, and applies one canonical batch; it does not parse source rows or write events itself. It composes the compact Health Commons desired-direction lookup into experiment progress-card snapshots without making query depend on the filesystem-backed Health Commons runtime. It must stay a thin composition layer: canonical record schemas and static lookup-ID family classification stay in `packages/contracts`, canonical writes stay in `packages/core`, imports stay in `packages/importers`, query projections and event display identity stay in `packages/query`, device runtime and control-plane composition stay in `packages/device-syncd`/`packages/cli`, inbox capture and read behavior stays in `packages/inboxd` and `packages/inbox-services`, and assistant/session state stays in the assistant runtime packages.
- `packages/health-commons`: workspace-private public Health Commons owner for biomarker pages, Goal guides, measurement methods, source pages, source-backed health guidance and symptom-safety decisions, exact page revisions, generated catalogs, a read-only generated SQLite FTS claim projection that resolves a full health question to one authored topic before retrieving sourced claims, typed-target source findings, and matching safety within that owner, consumed across local and hosted surfaces. It no longer publishes public protocols, experiment families, or an experiment catalog; private experiments do not depend on it. Assistant skills must not become a second owner for topic-specific public health knowledge; they remain for tool procedures and stateful product workflows.
- `packages/assistant-engine`: workspace-private headless assistant execution runtime that owns provider-turn execution, tool/runtime assembly, assistant state/outbox/status/store surfaces, assistant automation, the single assistant input spine, assistant-specific vault/inbox/knowledge tool surfaces, hosted computer-use dynamic tools, Murph-managed package skill assets under `skills/**`, attachment prompt-bundle audit support, and active-outbox reconciliation for assistant-owned one-time delivery staging under the exact flat assistant-runtime generated-delivery directory. Broad low-frequency native tools keep their argument contracts and set Codex `deferLoading` at `thread/start`, leaving direct-model `tool_search` and code-mode `ALL_TOOLS` discovery to the pinned App Server rather than adding a Murph-owned discovery protocol. Automation advertises its complete generated runtime schema with self-contained action branches. The canonical JSON supplement preserves nested constraints when the pinned Codex renderer still shortens large nested types. The full dynamic-tool catalog participates in the native-thread contract fingerprint, so a descriptor change starts one fresh provider thread for an incompatible resumable session. That transition reuses the bounded committed-transcript replay, removes a leading orphaned assistant reply when an omitted prefix precedes retained member/assistant exchanges, and marks omitted older context as incomplete with an instruction to inspect authoritative state or clarify rather than invent prior intent. If no member message survives, replay drops ordinary dependent assistant output but retains transcript entries marked as standalone assistant context by the existing transcript owner. Scheduled notifications, Assistant Ask continuations, and imported private completions share that semantic fact; durable outbox provenance remains only as compatibility for private completions persisted before the additive field. After the successful turn persists the current contract fingerprint, later turns resume the new thread normally. The stable assistant prompt may route to those package-owned skill files through `$MURPH_ASSISTANT_SKILLS_ROOT`; local and hosted runtime env setup stamps that var to the canonical package-owned skill root. Hosted native Codex skill rendering stays disabled because rendered runner-local paths can break hosted prompt-cache stability. It consumes neutral vault usecase services, runtime loaders, and assistant vault path helpers from `@murphai/vault-usecases`, and consumes provider-target normalization plus hosted provider-preset/config helpers from `@murphai/operator-config` instead of owning duplicate copies.
- `packages/operator-config`: workspace-private operator and setup configuration surface that owns persisted operator defaults, hosted assistant config, assistant backend target normalization, hosted provider-preset/config helpers, runtime-env helpers, device/channel readiness helpers, and CLI/shared command contracts
- `packages/gateway-core`: published transport-neutral gateway boundary package that owns the shared gateway contracts, route helpers, and opaque ids used by transport adapters; projection snapshots and event polling are retired and their public API removal requires the next shared major release
- `packages/assistant-runtime`: workspace-private headless hosted assistant execution surface that exposes one-shot inbox/bootstrap/assistant/outbox/device-sync runtime behavior behind explicit runtime context, owns the canonical hosted runtime launch spec for semantic env splitting, forwarded env profiles, platform-only runtime config, typed resolved config, typed parser toolchain validation, commit timeout, runtime-env projection, and hosted runner executable PATH entries, consumes `@murphai/assistant-engine` and explicit `@murphai/operator-config/*` owner subpaths instead of the umbrella config root, now treats the durable operator `hostedAssistant` config as the only persisted hosted assistant source of truth, consumes shared messaging ingress contracts from `@murphai/messaging-ingress` rather than defining provider semantics itself, stages hosted conversation mailbox input into `AssistantInputEvent` records, may defer intermediate foreground checkpoints, services projected wakes of every reason through the existing timer before the idle floor or retained-work deadline without publishing a snapshot, and keeps dirty hosted runtime state dirty until the runtime-owned idle-floor—or last-chance shutdown—`idle_shutdown` checkpoint succeeds. It stamps sanitized pending assistant-runtime issues at occurrence with the authenticated invocation attempt, stable `cloudflare-hosted-runner` identity, and public release SHA embedded in the runner bundle, then exports those records through the injected runtime platform instead of persisting raw hosted diagnostics in Cloudflare; a later export retry never replaces the occurrence attempt. Hosted semantic behavior such as channel readiness and device-sync enablement arrives as typed runtime config rather than being rediscovered from ambient env in lower layers while Cloudflare's container runner binds image-owned native parser paths inside the container.
- `apps/web`: hosted Next.js integration control plane for Vercel-style
  deployments, backed by Postgres/Prisma for device OAuth sessions, short-lived
  hosted device connect intents, opaque public device-connection ids plus
  blind-index ownership mapping, typed durable connection summaries, sparse
  sync signals, token-audit history, hosted member
  core/identity/routing/billing/email-authorization slices, hosted legal
  consent event/grant state, hosted onboarding webhook receipts, hosted Stripe
  receipt/retry state, the canonical hosted AI usage ledger plus monthly
  allowance aggregate, immutable purchase/referral usage-credit entries with
  entry-keyed remaining projections plus their bounded member projection,
  conversational usage-referral state, an anonymized hosted assistant-runtime
  issue sink with retention metadata and no member relation, anonymous-by-default
  hosted product-feedback rows, encrypted hosted mailbox rows, signed hosted user
  crypto root-envelope rows/audit events, hosted workspace checkpoint
  metadata, hosted computer runs/handoffs with one member-scoped Kernel profile
  name, and redacted hosted runtime logs/status. It is the canonical owner of
  hosted product and control facts, including legal consent, product-feedback
  intake, device-sync authority, referral
  attribution/qualification/reward authority, and hosted computer-use browser
  lifecycle/checkpoint state. Temporal owns execution wake orchestration, and
  the app-local Vercel OIDC adapter remains for browser/session/status/deletion
  calls into Cloudflare.

  The Web-owned operator usage dashboard is a bounded projection over those
  canonical owners, not a second usage read model. Hosted-member traversal uses
  primary-key keyset pagination with a 25-row page and cap-plus-one evidence;
  row-level mailbox and immutable-usage aggregates admit only those page IDs.
  Whole-population cards are scalar SQL aggregates. Each displayed row reuses
  the canonical allowance gate plus exact persisted-period timestamp in its own
  short sequential repeatable-read transaction, so no dashboard transaction
  spans members and no off-page member receives gate work.

  The Web-owned Growth dashboard also derives the recent-member retention
  section as one bounded projection, not a second analytics owner. It selects
  at most the 20 newest personal members in one added query. The dashboard's
  existing personal-message groupings for rolling-seven-day and current-UTC-day
  active users also select count and latest receipt fields, so the section adds
  no mailbox query. It uses `HostedMailboxItem.createdAt` receipt time and
  `conversation.message`, and every displayed activity fact stays within the
  live rolling seven-day window instead of claiming lifetime history from
  retention-bounded rows. It selects no billing relation, message content, or
  decrypted identifier, excludes group and thread-container identities, and
  leaves per-participant group activity in the anonymous Growth projection.
  One sequential blind-index lookup also excludes the configured fixed-identity
  production canary from personal-member, trial, status, retention, and direct
  activity results. Daily snapshots apply the same member exclusion and omit
  Linq deliveries attributed to the canary member's canonical current or
  pending Linq chat lookup key; previously aggregated snapshots remain
  immutable. The public lifetime message total uses the same filtered message
  counts for its live window, retaining ordinary chats on the same sending line
  and unattributed Linq deliveries. Both readers perform one bounded routing-row
  read after the canary identity lookup. The public read adds those two sequential
  lookups to its existing snapshot aggregate and three parallel message counts;
  it adds no content read, external call, transaction, or persisted correction.
  Composed with sponsorship reads, the page can queue at
  most 27 database operations at its read peak (previously 26); the shared pool
  still caps live connections at 15. This projection adds no transaction,
  decrypt, external call, retry, or fallback.

  Hosted device-sync scheduling keeps one canonical connection timestamp:
  Web's `nextReconcileAt` is the provider cadence and the only timestamp the
  global due-reconcile sweep may consume. The encrypted system-mailbox item
  remains the exact owner of connection-specific and scheduled wake work while
  any job created by that wake is retryable. Before checkpoint publication the
  item is narrowed to unfinished job hints with their original kind, payload,
  dedupe identity, next retry time, remaining attempt limit and consumed attempts; after terminal
  success or failure, full control-plane reconciliation must be accepted before
  a checkpointed post-record with zero retained jobs may publish the retained
  provider cadence and remove the item within that same runtime admission,
  followed by the existing removal checkpoint. A version conflict performs one
  fresh canonical hydration without admitting wake hints or dirty work again,
  carries the same-epoch pass's provider cadence and dirty terminal evidence,
  and repeats the full reconciliation; another conflict fails without clearing
  mailbox authority.
  Publication also requires
  the wake's non-null connection epoch to match a current active connection.
  Restored records return to the ordinary full-reconciliation path, while
  legacy epoch-less, replaced, missing, or terminal connection records have no
  cadence authority and drain without a write. Web dirty rows
  independently remain authoritative for dirty resource/deletion work until
  terminal acknowledgement.
  Default invocations can prepare one bounded device import alongside an open
  model turn using their existing canonical write port and receipt history.
  Foreground admission remains independent of provider I/O; reply preparation
  cancels the importer and joins any current commit before checkpointing.
  Completion waits on the existing mailbox recording/checkpoint owner, with no
  second workspace, lease, durable queue, or system-mode handoff. See the hosted
  runtime protocol for the per-checkpoint progress boundary.
  Hosted snapshots intentionally exclude the device-sync SQLite execution cache,
  so a cold runner reconstructs unfinished work from those existing durable
  owners. Mailbox ordering is per connection, preventing one connection's future
  retry from blocking due work for another. This adds no scheduler or queue.

  The shared public footer may read incident.io's fixed, public, bodyless,
  queryless status summary directly from the browser. The response is display
  evidence only and creates no product, incident, or availability authority.
  Hosted Web keeps the global referrer policy at `strict-origin` and limits CSP
  connectivity to the exact status-page origin, so the request carries no page
  path, query, fragment, account data, prompt, health content, or message
  content. Ordinary browser technical metadata still reaches incident.io and
  is disclosed in the public subprocessor register.

  The public Food comparison may search for brand logos directly through
  Brandfetch when its optional client identifier is configured. The browser
  sends only a bounded brand name plus a broad food category to the fixed search
  origin with no referrer or credentials. It sends no user search term, UPC,
  nutrition, test, account, or health data. The client accepts only matching
  brand names and fixed Brandfetch CDN image URLs. A missing or failed logo uses
  local category art. Hosted Web stores no logo copy and runs no proxy. Results
  are deduplicated in page memory. CSP admits only the fixed Brandfetch API and
  image origins.

  Nullable hosted-member model and reasoning preferences are web-owned,
  billing-gated control facts. Managed OpenAI personal chats default to GPT-6.1
  Terra. Every group defaults to GPT-6.2 Sol without a subscription requirement.
  Terra and Luna are available without a paid model entitlement.
  All supported Sol versions require an active paid direct or family subscription
  in personal chats; group rooms are exempt. Astra remains personal-only
  and requires paid Edge or Max. Settings shows the same availability as chat
  configuration. The Terra rollout clears all existing personal and synthetic
  group model overrides once; subsequent explicit choices remain saved, while
  a null preference follows the scope-specific default. An explicit Terra choice
  in a group is stored so it remains distinct from the derived room default.
  Ineligible personal Sol choices fall back to Terra without erasing later saved intent. New managed recipes and
  automation guidance use GPT-6 Luna for fixed cues and bounded low-risk workflows
  with a few targeted reads; ambiguous, research-heavy, sensitive, or demanding
  sourcing work retains GPT-6.2 Sol or the explicitly selected stronger model.
  Morning Journal uses its managed Luna pin. Web opening replies
  also use GPT-6 Luna. At scheduled execution,
  automation pins use a reviewed OpenAI replacement map: GPT-5.6 Terra becomes
  GPT-6.2 Sol. Stored GPT-5.6 Sol, GPT-6 Sol, GPT-6.1 Sol, GPT-5.6 Luna and
  GPT-6 Astra selections resolve to the current model in their family across
  conversations, profiles and scheduled work, and new writes reject them.
  Explicit reasoning survives; an omitted pinned value uses the replacement model's
  default. This adds no deploy-time scan or state write;
  new runtime code activates replacements on the next execution. Future versions
  require a reviewed map update, and rollback restores prior resolution.
  The common reasoning set remains `low`/`medium`/`high`/`xhigh`, with low represented
  by an absent reasoning override. Web always projects the resolved model
  explicitly so a runner environment cannot restore an older default.
  Synthetic thread-container members may store an explicit room model override
  through accepted group input.
  Their provider and reasoning remain fixed to OpenAI and `low`. The signed
  hosted-workspace read projects the resolved personal or room model to
  Cloudflare for the next invocation; a running turn keeps the target it
  started with, and neither the vault nor the hosted workspace snapshot stores
  a second preference.

  Lapsed personal billing (paused, past due, canceled or unpaid) permits AI
  only while the person's existing usage-credit balance is positive, unless
  valid Family sponsorship provides allowance. Unsponsored lapsed people use
  the zero-limit lifetime period; stale direct paid metadata, including a future
  period end, never grants included capacity. Read-only checks, admission and
  settlement resolve funding through the same allowance owner. This performs
  no Starter enrollment, credit grant or billing write. Exhaustion restores the
  billing-inactive notice rather than a Starter usage notice. Already-admitted
  usage still settles, with existing overshoot absorption and frozen beneficiary
  semantics. Suspension and health-data consent remain ahead of new spending.
  Personal credit cannot sponsor room creation, room access or another member;
  those callers use the access owner's explicit sponsorship-only check. New credit
  purchases, referral qualification and welcomes retain strict eligibility.

  Monthly and valid in-window trial allowance remain measured and noticed,
  retaining requested-model and served-model attribution. Subsequent
  usage-bearing work is denied only when included capacity and generic usage
  credit are both exhausted; the crossing operation may finish, and accepted
  input remains durable and pending. Included capacity is consumed before
  carryover credit. The beneficiary row lock is the sole serialization point
  for usage-credit grants, purchase reservations, debits, projection
  adjustments, the compact balance/version projection, and relevant
  checkout/refill admission; base allowance remains separate. An admission
  path that also locks a distinct payer takes the beneficiary lock first. A
  beneficiary may occupy at most 32 grant slots: a positive active grant
  projection or an unfulfilled purchase whose provider-final release marker,
  `grantSlotReleasedAt`, is null. Every shared capacity inspection reads at most
  33 combined occupied rows; a 33rd fails closed as overflow. Grant projections
  carry immutable beneficiary/FIFO identity behind a partial active-grant index,
  and unfulfilled reservations have a matching partial beneficiary index, so
  those bounded reads do not scan zero-balance or terminal history. At the boundary,
  purchase fulfillment may replace only its exact reservation; an unreserved
  grant is rejected. Settlement similarly locks and inspects at most 33
  positive grants, rejects more than 32, and computes FIFO allocation with
  window sums. The same data-modifying SQL statement updates affected grant and
  purchase projections set-wise, updates the beneficiary projection once, and
  inserts every debit.
  Replay reads at most 33 debit rows and rejects more than 32 before bounded
  validation. Refund and dispute convergence performs one final shared capacity
  inspection after all signed adjustments; crossing the slot boundary rolls the
  transaction back before the Stripe receipt binds so its existing retry owner
  can replay. Purchase and referral producers share that immutable ledger; only
  purchase-backed entries participate in Stripe refund/dispute reversal, while
  earned referral rewards are final. Web derives Settings and read-only
  `murph.plan_usage` from that same owner without persisting a forecast or
  granting runtime billing authority; synthetic thread containers receive a
  bounded unavailable result rather than personal plan facts.

  A genuinely new personal, Family, or group purchase that reaches the 32-slot
  boundary returns the distinct `HOSTED_USAGE_CREDIT_CAPACITY_CONFLICT` HTTP 409;
  true eligibility failures remain 403 and exact purchase replay resolves before
  capacity admission. Group funding preflights that serialized capacity before
  Customer preparation, then revalidates after preparation before reserving a
  slot. The shared top-up dialog maps only that exact code to a truthful temporary
  block with no alternate-amount suggestion.

  Personal and exact Family-member top-ups use the server-owned $5, $10, or $25
  one-time offers. Hosted-group funding keeps the same purchase owner and
  payer/beneficiary split, but its primary flow is a durable payer authorization
  for one group with a $5, $10, $20, or $50 calendar-month maximum. Activation is an
  ordinary $5 usage-credit purchase available at any current group-capacity
  state. Later purchases are deterministic exact-$5 `HostedUsageCreditPurchase`
  rows admitted only at the existing beneficiary-serialized
  settlement/capacity seam when capacity is low or exhausted. Ordinary
  automatic refill admission returns no refill at 32 occupied slots; overflow
  is an invariant failure. The authorization stores status, selected cap, and
  anchored period only; fulfilled
  plus pending purchases derive the current-period commitment, while
  `HostedUsageCreditEntry` remains the sole balance and carries unused credit
  across sponsorship periods. A partial unique database index permits only one
  live automatic sponsor per group.

  Current-policy personal and Family purchases resolve the exact Murph billing
  Subscription whose Customer matches the purchase. Hosted-group funding has no
  required Murph billing Subscription and may use the attached Customer default
  or the only attached card. The initial purchase establishes the reusable card;
  automatic refills reuse the existing saved-card PaymentIntent, bind-before-
  confirm authority check, verified Stripe-event grant, refund/dispute handling,
  and runtime recheck. Refill admission under the beneficiary lock is the
  linearization point for need and cap headroom: the deterministic purchase is
  the durable exact-$5 reservation. The provider sweep later rechecks the
  authorization, period, cap, purchase identity, and runtime access, but does
  not reinterpret need after admission or hold a database transaction open
  across Stripe I/O. Any credit not ultimately consumed carries forward. The
  existing minute Stripe sweep dispatches admitted purchases post-commit; ambiguous
  provider outcomes retain the deterministic purchase, while safe card or
  authentication failure marks the authorization recovery-required and privately
  notifies only the payer. Same-period payer recovery reuses the failed purchase
  only while its exact $5 still fits under the current cap; otherwise it leaves
  that history failed and reactivates at cap without provider work. Period
  rollover is lazy and activation-anchored, including end-of-month behavior.
  Cap increases require explicit payer confirmation; a decrease below already
  committed charges is deferred to the next period. Refills are silent. The
  assistant/room sponsorship projection exposes only sponsored versus
  unsponsored. A separate room-public usage read may expose one bounded
  `includedUsageUsedPercent`: Web derives it only from current-period included
  spend and the room's included limit. It never reveals payer, cap, charges,
  credit balance or source, remaining capacity, period dates, message counts,
  or refill state or events. Only
  verified Stripe-event reconciliation can grant purchased credit; a browser
  return or synchronous PaymentIntent response
  cannot. Conversational referrals instead require explicit arming by
  one trusted current sender, reserve both rolling caps under the beneficiary
  serialization boundary, bind only to that referrer's next newly created
  thread container, normalize Linq and Telegram evidence into one
  provider-neutral qualifier, freeze pre-expiry qualification in the ingress
  transaction, and converge immediate plus bounded minute recovery on
  one fixed server-catalog grant and one source-mailbox celebration fence. A new
  grant clears the current block when capacity becomes positive and requests
  the normal runtime recheck through the durable event owner so pending
  accepted work can resume. Inactive, suspended, or malformed entitlement, and separate daily Linq
  anti-abuse gates, remain enforceable.

  The current group-tool privacy projection is
  `{fundingNeeded,fundingUrl,includedUsageUsedPercent}`. A successful current
  Web projection already proves a positive included limit; an inactive or
  malformed limit makes the whole read unavailable rather than creating a
  second successful shape. Web computes the required integer from included
  usage only: return `0` when counted current-period included spend is not
  positive; return `100` when spend is at least the limit; otherwise return
  `max(1, floor(spend * 100 / limit))`. Credit purchases, referrals, automatic
  refills, carryover, and remaining effective capacity do not enter that math,
  so adding or consuming credit cannot lower or reset the percentage. A new
  included-usage period may reset it. `100` means at least all included usage
  has been used; it does not mean that the room is exhausted because credit may
  remain.

  The runtime requires and preserves the aggregate on the current successful
  shape. A funding-only current response is rejected instead of serving as a
  rollout compatibility shape; the assistant reports quantitative status as
  unavailable and must not reconstruct it from urgency, funding, sponsorship,
  or conversation history. The immediately preceding optional
  `sponsorshipStatus` and the older exact
  `{capacityState,fundingUrl,periodEnd,remainingPercent?}` response remain
  legacy-facing reader branches only. The oldest shape derives only the funding
  boolean; its period, remaining percentage, and funding-setup fields are
  discarded. In the current shape, `fundingNeeded` is false for healthy
  capacity and for low capacity with an available or pending automatic refill;
  it is true for low capacity without automatic recovery and for every
  exhausted room. `fundingUrl` remains the capability for an explicit
  contribution at any valid capacity.

  Assistant policy may disclose the included-used aggregate only after a
  participant explicitly asks how much AI usage the room has consumed or asks
  for the room's current usage status. The answer is approximate and scoped to
  included usage in the current period. Proactive depletion messaging, general
  funding options, and funding requests use `fundingNeeded` and `fundingUrl`
  without mentioning the percentage. The transport returns facts and never
  infers conversational intent. Filesystem-capable group-chat turns load the
  detailed low-usage skill. Group-email turns cannot read that skill, so the
  stable prompt carries only the compact explicit-question contract: one
  `read_usage`, the bounded under-100/at-least-100 wording, authoritative
  unavailability, and the prohibition on remaining-capacity inference. It does
  not grant the spoofable email sender any mutation authority. A Web-owned
  exhaustion projection always appends the current URL to the ordinary group
  pause copy.

  The Web producer, strict runtime reader, and assistant policy ship as one
  product change. There is no strip-only reader phase or rollout-only feature
  flag. A mixed-version Web/runner window may temporarily make this strict read
  fail; that availability tradeoff is accepted. Once both components converge,
  the direct group usage read must succeed. Existing legacy-shape branches may
  be removed only after their producers are neither routable nor rollback
  candidates and every older warm runner has drained.

  The app-local GCP KMS adapter owns web-side root wrapping plus authority
  signing. Hosted billing may store an encrypted unverified Stripe checkout
  email for Settings prefill and transactional welcome or cancellation-feedback
  delivery, but never for account lookup, direct-public sender authorization,
  or email-linked channel state until first-party email proof verifies it. Welcome, internal
  signup, and cancellation-feedback mail retain their existing bounded,
  idempotent Resend ownership. The internal signup email follows a committed
  member activation across Starter enrollment, Checkout success, Stripe
  reconciliation, and Family invite acceptance from the browser, Linq, or
  Telegram; its one post-response task is registered at the first post-commit
  boundary, and both its read and attempt claim use canonical hosted access,
  including Family sponsorship. Before that access read or attempt claim, the
  configured fixed-identity production canary is resolved through its canonical
  phone blind index and skipped. The first authenticated website or companion
  request may write one schema-closed signup context while the notification is
  pending: server occurrence time, validated IANA time zone, closed signup
  surface, and Vercel's advisory network city/region/country headers. Web
  encrypts that context with the member control root and never stores the
  request IP or precise coordinates. The context row carries a 24-hour expiry;
  reads stop disclosing it at that boundary, and the existing hourly hosted
  retention owner retires expired or missing-expiry ciphertext in indexed,
  locked batches. A database trigger clears both ciphertext and expiry for
  every durable email-attempt claim, including one from a rollback runner, and
  prevents a later context update from restoring it. The email labels the
  network location as approximate. It uses member creation time in UTC and
  labels an exact fallback as the activation surface when no request context
  exists. It does not read or include member email addresses or phone numbers.
  Unreadable optional context degrades to that context-free fallback instead of
  suppressing the one allowed notification attempt; batch activation omits the
  source when it lacks per-member provenance. The email excludes member and
  provider event identifiers. A welcome-only or later paid-billing event is not
  signup evidence. Later
  successful payments and accepted-invite replays must not repeat activation
  side effects, and email paths must not persist provider payloads or expose
  recipients in logs.

  Reserved support escalation uses the existing product-feedback callback as a
  one-turn explicit action. A verified-private request for Murph human support
  authorizes one account-linked call with Murph's bounded, de-identified
  product-only explanation after the reserved prefix; Murph does not first
  display it or ask for separate approval. A generic bug handoff, group, or
  unverified audience does not authorize the reserved shape. The callback keeps
  the linked marker server-authored and the written issue in a separate
  anonymous detail row; the paired detailed-email behavior reads that row back
  before provider entry. This adds no second consent or state owner.

  Web persists that call as two deterministic rows under its existing owner:
  one member-linked row with a fixed server-authored marker and one anonymous
  row containing Murph's bounded, sanitized, de-identified product issue in its
  own words. The first three distinct member escalations per UTC day may send an
  immediate plain-text support alert that pairs that stored issue with the
  internal feedback and member ids. Web reads back and validates both rows
  before provider entry and formats from the first stored issue, so replay
  reuses one body and Resend idempotency key even if a later callback supplies
  different wording. Missing, linked, unsanitized, still-prefixed, or malformed
  detail fails closed. The alert has no raw-message, transcript, or provider-
  payload input and formats only the stored model-authored issue. The model
  contract forbids copied wording and private categories, while the deterministic
  sanitizer remains best-effort rather than semantic proof; the explicit request
  accepts that documented residual risk for the dedicated internal recipient.
  The path adds no table, queue, cursor, approval state, or delivery owner.

  A separate authenticated ten-minute Vercel cron performs work only during the
  6pm Eastern hour and sends one daily internal product-feedback digest through
  that existing Resend transport. Web reads its owned
  `HostedProductFeedback` rows from the prior 6pm-to-6pm window for the three
  server-allowlisted product-feedback kinds. Ordinary feedback retains the
  callback-bound private member or group-container member in the existing nullable
  `member_id` column; the model cannot select linkage. Linked rows follow the
  existing member deletion cascade, while historical unlinked rows remain anonymous.
  The digest uses each displayed row's server-controlled internal member id only
  as an in-memory grouping key, renders neutral ordinal `Member / group` headings
  with fixed kind labels nested inside, and moves every unlinked groupchat or
  anonymous row into one final section.
  The member ids themselves never enter the email body. A grouped aggregate
  retains truthful per-kind totals, while the deterministically ordered row read stays capped at a fixed
  limit and reports omitted remainders by kind without trying to attribute
  unread rows to a member. Both indexed queries share one window filter, and
  the row read selects only kind, member id, and summary; it never reads the
  member relation, internal feedback id, changelog metadata,
  health data, contact data, or raw conversation; summary text entered email
  scope only because capture already bounds it to a product-only summary that
  passed the deterministic contact-detail and secret-token scrub. Recipients
  come from a
  dedicated environment allowlist, and every same-hour attempt reuses the
  Eastern day key as the Resend idempotency key. Missing configuration fails
  before the database read. This adds no digest table, cursor, scheduler,
  retry queue, or second feedback owner. Summaries beginning with the reserved
  `Usage optimization audit:` prefix are excluded from the product-feedback
  query and read separately with the same window, kind allowlist, row cap,
  projection, and recipient list. Nonempty usage windows send a separate
  `Monthly usage reports — <day>` email with report totals and overflow counts,
  without feature-request labels or member identifiers. The managed usage
  optimizer runs every 30 days and requests 30 days of usage diagnostics,
  preserving its existing automation identity. Member cycles are staggered,
  so the daily email sweep sends the usage email only on a fixed 30-day
  cadence anchored on 2026-11-07, covering the full 30 days since the previous
  cadence day, and skips empty usage windows.
  Usage delivery has its own `hosted-usage-report-digest/<day>` Resend key,
  so retries after a partial send reuse each email's original key.

  Inbound hosted conversation traffic appends one canonical
  `conversation.message` mailbox item with provider/channel detail inside its
  payload. Hosted device-sync persistence stays provider-generic; the signed
  scheduled wake sweep selects due-reconcile candidates and appends bounded
  `device-sync.wake` mailbox handoffs for the Temporal global reconciler.
  Webhook freshness is not scheduler input: Web persists dirty state, appends
  one bounded wake on a clean-to-dirty transition (routine Junction daily totals
  defer it up to sixty minutes for the scheduled sweep), and the runner drains and
  acknowledges dirty-pending rows through signed callbacks. Web classifies,
  compresses, and seals dirty payloads and prepares clean-to-dirty mailbox
  crypto outside consent/member/connection locks through request-local
  capabilities; the final transaction revalidates consent, exact connection and
  source authority, the dirty snapshot, and every applicable prepared root
  identity before mutation, with one fresh-cache full replan on drift. Hosted provider
  registration reuses the shared `device-syncd` provider-manifest assembly path
  rather than maintaining an app-local provider list.
- Group sponsorship remains an extension of the existing Web-owned
  usage-credit purchase, not a second billing or entitlement system. The vault,
  group-room model, Temporal, and Cloudflare own no sponsorship state,
  financial fact, expiration scheduler, or second delivery queue.
- `apps/cloudflare`: hosted execution plane for ensure-processing requests (callback-signed from the Temporal orchestrator, or Vercel OIDC-authenticated best-effort direct ingress wakes from `apps/web`) plus Vercel OIDC-authenticated browser-vault session, deletion, status, and web-owned Telegram usage-limit notice requests, plus signed memberless `bindings-v1` admission and deploy-smoke callbacks used to admit the versioned Temporal worker and verify the managed container image, with per-user coordination via container-enabled Durable Objects, active write-fence wake/replace behavior, encrypted hosted workspace snapshots, legacy encrypted artifact objects, encrypted runner-secret blobs, short-lived DO-local coordination metadata, derived gateway projections, and a native Cloudflare container image that runs one-shot inbox/parser/assistant/device-sync execution through `packages/assistant-runtime`; it owns execution coordination, configured env profile selection, user-secret allowlisting, image-owned native parser tool paths, Worker-owned provider credential injection through runner HTTPS egress interception, and adapter transport details such as local loopback URL rewriting, while runtime launch semantics and profile key sets come from `packages/assistant-runtime`. Web applies its hosted access-and-usage decision before exhausted runnable mailbox work reaches Temporal or the runner. Cloudflare receives no billing or credit projection, cannot grant usage, and performs no Stripe call. Web preserves hosted conversation input before admission, and allowance accounting runs after usage exists. Cloudflare/runner #587 or newer is the permanent rollback floor while Web omits the retired callback route. Cloudflare carries the signed plan-usage read as a transport-only runtime port and cannot select a member, billing action, or usage interpretation; it owns opaque runtime blobs only, not canonical hosted product facts outside the encrypted workspace snapshot, and it may verify signed ingress/runtime root envelopes and unwrap its P-256 recipient wrap without holding GCP KMS decrypt authority; foreground runtime work may defer intermediate checkpoints, the active invocation remains dirty until the runtime-owned idle-floor—or last-chance shutdown—`idle_shutdown` checkpoint succeeds, RunnerContainer never records pending checkpoint intent, and activity expiry is cleanup-only
- Runtime ownership is exclusively Web/Postgres. The finished migration gate,
  discovery/import, legacy selection and materialization are removed.
  [Hosted Postgres runtime ownership](agent-docs/references/hosted-postgres-runtime.md)
  owns the exact attempt, target, workspace, provider authority, resource cleanup,
  deploy-skew proof and workflow-gated schema contract cleanup. The terminal
  `cutover: "postgres"` wire field remains for deployed readers.
- Fresh member execution uses one globally eligible `RunnerContainer` fleet.
  Warm inventory is an allocation optimization within that fleet: the memberless
  coordinator maintains a configurable number of pristine current-release slots
  (two by default), and atomically removes a slot when claimed. In-place image
  transitions preserve this target and admit only the complete active or candidate
  image pair through both readiness gates. Deployment smoke separately proves
  the exact candidate image on a fresh serving slot before promotion. Warm and cold
  starts use the same opaque identity, immutable binding, invocation, retention,
  and retirement lifecycle. `HostedRuntimeOwner` persists the exact target before
  binding and remains the member execution and write-fence authority.
  Only fence-free `default` work from authenticated Web-direct ingress or an
  authenticated request with `conversationWorkPending: true` may claim ready
  inventory. Temporal derives that fact from fresh admitted conversation lag.
  Background-only work may reuse its member-owned warm container or start a
  cold target in the same fleet, but never consumes shared ready inventory.
  Pending targets reconcile before new allocation; uncertain binding or stop
  results retain that exact target and cannot create a second execution owner.
  The inventory coordinator owns speculative container prewarming through the
  ordinary startup and health path, with exact image/release and unused-slot checks.
  Runtime hydration starts in the background as for ordinary containers; actual
  invocation joins it. Standby launches no disposable Codex process. Deployment
  validates the software; the member-specific resident process starts only after
  workspace restore.
  Bound slots never return to inventory or change members. Legacy exact-user, small, next-bank and
  ENAM standby references retain their original namespace for recovery and drain;
  they are not fresh allocation paths. One fleet budget includes the temporary
  legacy application reservation until that application drains.
- Runner-secret storage is read only when its effective configured key allowlist is nonempty. Disabled overrides require no R2 read or decoding; configured overrides and historical account-deletion cleanup retain their existing owners.
- Web/Postgres owns the exact runtime attempt and generation. Native container
  receipts record execution and settlement for the persisted physical target;
  they cannot admit a successor. Completion callbacks first reconcile the
  canonical owner, resolve that target through the shared namespace router,
  and record the exact native receipt before requesting canonical completion.
  An early completion receipt can close admission while native cleanup remains
  unsettled. Only exact physical settlement releases the target for reuse;
  duplicate or stale completion never proves stoppedness.
- The same Cloudflare app owns one production database-health singleton that is
  deliberately independent of hosted Web and Postgres. A five-minute Cron
  Trigger asks a SQLite-backed `DatabaseHealthDurableObject` to discover and
  scrape the configured PlanetScale production branch, retain 30 days of
  normalized connection metrics or classified scrape failures, evaluate the
  branch-local PgBouncer and Postgres connection conditions, and page two
  preconfigured direct operator Linq chats. Its SQLite contains only counts,
  ratios, bounded state maps, error-counter baselines, failure codes, and alert
  admission state. After claiming the run lease, repeated or older scheduled
  timestamps use the newest persisted sample to resume only pending delivery;
  they do not scrape, replace evidence, increment counters, or readmit conditions.
  Before the six-check threshold, the existing failure counter is capped by the
  contiguous failed suffix of the newest five samples. This repairs inherited
  duplicate-slot counting while preserving already-thresholded one-shot state;
  the correction persists with the next sample in the admission transaction.
  Metric families normalize independently: an unavailable
  family stays null and its canonical allowlisted name is retained, while
  available families continue to drive their own conditions. Missing data is
  never treated as zero. Unusable collections receive one bounded retry after
  one second. The connection-error family retains ports 5432 and 6432 as
  independent region-plus-port monotonic series. Any observed supported port
  makes the family available. An absent port is diagnostic sparse label
  cardinality, not a collection failure, while an observed port can still
  contribute unsafe evidence. Any usable partial observation with only safe
  available evidence receives one bounded confirmation after one second;
  partial observations with unsafe evidence stay single-pass. A complete
  confirmation replaces the partial observation, an unsafe confirmation is
  returned immediately, and an incomplete or failed confirmation retains the
  original omission. PlanetScale's example 30-second Prometheus scrape
  configuration is not treated as a freshness guarantee or a basis for more
  provider calls. Parsed connection-error observations are evaluated in scrape
  order against a run-local baseline before that baseline is persisted. A new
  or reset series seen by the first partial is therefore initialized before the
  confirmation is evaluated, an increment between the two scrapes remains
  alerting evidence, and a series omitted by the selected final snapshot is not
  forgotten. When the original observation is missing only the whole
  connection-error family, a safe incomplete confirmation may join recovered
  supported-port counters to the original complete gauge evidence. Each
  observed port, including one first seen by confirmation, advances only its
  usable baseline; an omitted port retains its prior baseline,
  and new or reset region series are independently suppressed so an old delta is
  never replayed. A telemetry-only notification opens after six consecutive
  incomplete or failed collections. Every successfully parsed observation is
  retained, including an all-family-
  missing first parse followed by retry transport failure; `unavailable` is
  reserved for a check with no parsed observation. The first six-check threshold
  window counts incomplete versus unavailable observations, unions only
  canonical missing families, and sums parsed observations plus exact omission
  counts for ports 5432/6432 from checks where the whole family was absent. It uses the threshold
  time as the window end; one bounded
  evidence value on each existing sample preserves that provenance across
  restart. Structured warnings can retain a sparse-port omission during another
  collection failure, but durable evidence clears that diagnostic count unless
  the canonical connection-error family is missing. This preserves the legacy
  reader correlation invariant across rollback. Legacy single-port monitoring
  obligations remain readable. If any sample in the
  six-check window predates detailed port
  evidence, the aggregate keeps port detail unknown instead of presenting a
  partial ratio as exact. Structured collection warnings include the bounded
  parsed-observation count and per-port omission counts without raw provider
  payloads. One bounded
  obligation in the
  existing incident row survives a busy pending slot and restart while telemetry
  is incomplete. Recovery clears an obligation that has not entered a pending
  body, preventing a delayed page for an already recovered gap. A pending
  telemetry-bearing body remains immutable until acknowledged because delivery
  may be ambiguous. A later gap after unadmitted recovery starts a fresh window.
  An owed telemetry page alone does not occupy a closed
  provider fence. Before an incident admits its
  first page, concrete evidence—including either connection-error category—that
  appears on the threshold or a later sample persists in one combined immutable
  body, so the exact pressure and truthful telemetry facts share the next
  eligible attempt and one acknowledgment cycle.
  An acknowledged-incident recurrence waits for the eligible sample, which
  includes any still-current unsafe evidence and labels historical telemetry by
  its own observation time. A complete collection rearms unadmitted telemetry
  immediately; admitted telemetry rearms after acknowledgment. Its additive alert-state and
  sample-evidence columns preserve the existing schema version; current code
  also recognizes a telemetry pending body cleared by the
  prior Worker, preventing a duplicate after rollback and re-upgrade. Concrete
  unsafe conditions retain paced recurrence, but acknowledged monitoring
  evidence cannot enter their later pages without a currently owed obligation.
  Port 5432 retains the direct migration-admission interpretation. Port 6432 is
  reported only as pooled application connection errors because the provider
  metric has no reason label and cannot identify a specific rejection cause.
  First-incident and non-replayable connection-error alert admission shares one
  synchronous SQLite transaction with sample/baseline
  persistence; an inside-fence connection-error body excludes co-occurring
  replayable evidence, and acknowledged replayable recurrence is admitted only
  from the current sample once the attempt fence opens. Any connection-error
  delta observed while the single immutable message slot is occupied
  accumulates as category-specific count-plus-check-time evidence in the same
  alert row and transaction that advances the persisted sample baseline. After
  the older message is acknowledged, the next run atomically promotes that
  evidence into the one pending message slot; provider pacing still applies,
  and retry never mutates a provider-entered body. Before posting, the monitor
  resolves both direct chats and requires two distinct sole external recipients.
  Primary recipient
  identity is a prerequisite for secondary provider entry, so an unresolved
  primary identity suppresses both operations while an unresolved secondary
  identity may still allow the primary. Delivery health is independent from
  identity: a known but unhealthy primary destination does not block a healthy,
  distinct secondary. If distinct chats resolve to the same recipient, only
  the primary operation may enter Linq and the page stays pending until
  configuration is corrected. Otherwise the two direct-chat deliveries settle
  independently: the primary retains the existing
  idempotency key, the secondary uses a stable derived key, and a partial
  failure retains the pending page for a later globally paced replay. Only
  acknowledged entry to both distinct recipients clears a pending page. The
  legacy physical SQLite sample column names remain deliberately compatible;
  current code stores the generalized two-port baseline and aggregate delta in
  them, while additive pooled-defer columns keep schema version 1 rollback-safe.
  SQLite contains no connection URL,
  credential, query, member identifier, phone number, or raw response. This is
  operational monitoring history, never health truth, routing authority, or a
  product control plane.
  The Web-owned reply-latency and durable mailbox-progress monitors remain
  separate Resend-email incident owners and never fall back to this Linq path.
  They share one generic compare-and-set email lifecycle and the existing
  `HostedLinqAlert` storage owner, but retain independent singleton rows so one
  active latency incident cannot suppress a later error-code-independent
  progress stall. A separate per-message typing monitor reuses the existing
  operational Resend sender and `HostedLinqAlert` retry ledger. It carries the
  Web route receipt time and optional early ingress typing acceptance on the
  existing ingress trace, compares the earlier of typing and provider start for
  direct Linq (typing only for Telegram) against the warm 3-second or cold 8-second cutoff, and creates one immutable alert per trace.
  Direct turns start typing when the model request fires (`turn/start`); direct Linq media
  may start during preparation. A confirmed Web tapback holds direct iMessage
  typing until the final-answer item starts or 30 seconds after the first typing
  request. Preparation hands the same gate to the turn; the advisory lookup
  and cleanup never delay execution or delivery. Groups type only while a finished message draft
  is held for sending; no-reply and reaction-only drafts stay silent. Web stamps ingress group
  directness with the deferred webhook receipt so the typing monitor excludes queued groups.
  Runtime typing/restore callbacks and the existing alert cron trigger bounded
  asynchronous evaluation. The detailed classification, missing-evidence,
  recovery, and retention rules live in `agent-docs/RELIABILITY.md`. The progress
  read is observability only: it neither advances mailbox state nor signals
  Temporal or Cloudflare.
- Hosted deployment topology has one generated Cloudflare config/deploy owner
  and two manual protected-main targets: `production` and `preview`. The
  `preview` target is a separate trust boundary, not a mode inside production:
  its Web database, crypto context and keys, callback authority, Temporal
  namespace/task queue, Worker, and R2 resources must be isolated and
  environment-scoped. Deployment context selects the Vercel OIDC audience, and
  preflight rejects cross-context crypto/OIDC or production Web/resource
  aliases before provider mutation. The preview target adds no second runtime,
  state owner, or Wrangler environment tree.
- `packages/cli`: the private hosted `@murphai/murph` package plus the `vault-cli` binary, an incur-backed typed operator surface over core/importers/query, quick workout capture as a workflow facade over canonical `activity_session`, `body_measurement`, and `workout_format` primitives, env-gated `route estimate` routing through a CLI-owned Mapbox implementation for distance/duration, temporary address or hiking-POI lookup, and optional approximate elevation, CLI-owned hosted device command contracts, CLI-owned command helpers for the selected vault, one shared bound assistant/vault tool catalog with turn-scoped profiles for canonical memory, canonical automation, assistant runtime inspection, and derived knowledge, bounded vault text reads, deterministic inbox document-preservation helpers, and vault query/write operations across assistant turns, shared assistant-engine Linq support, explicitly injected hosted email delivery, hosted onboarding lifecycle commands. Programmatic assistant and vault/inbox surfaces stay in workspace-private owner packages such as `@murphai/assistant-engine`, `@murphai/operator-config`; the release flow bundles those private owners into the public CLI tarball when needed instead of publishing them as standalone npm products.
- `fixtures/` and `e2e/`: deterministic fixture corpus and end-to-end smoke flows

### Cross-platform initial onboarding

Postgres owns the one-time hosted-member onboarding fact through
`hosted_member.initial_onboarding_completed_at`. The migration backfills every
member that predates the field as complete. Its rolling-deploy compatibility
default also marks rows from the still-serving legacy writer complete, while
the current member creator explicitly writes null so new-version members begin
pending. Remove that compatibility default only in a later deployment after
the legacy writer can no longer serve. Every authenticated Home load reads the
canonical fact and renders the flow while it is pending; query markers and Web
session history are not eligibility owners. A user-initiated connection result
temporarily takes foreground priority on Home, then its close refreshes plain
Home so pending onboarding can render without competing dialogs. The iOS
companion reads the same fact through the bearer-only companion route. Optional
contact projection may remove only the contact-card step when unavailable on
either surface; it cannot block the public catalog or the member's continuation
to Health. The native
client receives the closed web-owned persona, voice, tone, and contact-avatar
catalog and keeps only unsaved presentation state; it has no durable completion
flag or parallel catalog.

Persona save and explicit persona skip/dismiss both use one shared transaction.
The transaction locks the member row, refuses to overwrite preferences after a
prior completion, writes all selected style fields through the existing
preference owner, and then records completion. The first surface therefore wins
an app/web race; a stale second surface receives `completedNow: false` and
closes without replaying the welcome state. Contact-card skip merely advances
the flow. Foreground native refresh and a fresh website load both re-read the
same fact. The short-lived native vCard handoff reuses the existing signed card
claim and never makes the app a routing-data owner.

### iOS address-book advisory names

The iOS companion owns the optional system Contacts prompt and produces one
bounded, replace-all projection of explicit international phone numbers to
safe first names plus optional last initials. Contact values are request-local
on the device. Web converts each phone through a dedicated non-exportable GCP
KMS MAC key into a member-scoped token and stores only that token/version plus
the encrypted label. Postgres and the ordinary hosted content-encryption keys
therefore do not contain the authority needed to enumerate phone numbers.
This is not zero knowledge: the live Web principal with MAC authority can test
candidates, and provider/runtime processing may pair a live roster handle
with a label.

One CAS projection row owns revision, replay, and enabled state; child rows own
the tokens and encrypted labels. Full replacement, explicit deletion,
permission-loss deletion after the companion next reconciles in the foreground,
and account deletion use that one lifecycle. Replacement remains gated by
active access and current launch consent. An enabled projection remains active
until one of those deletion paths runs. It has three Web-owned,
route-authorized presentation consumers: the model-triggered live participant
roster, the automatic authenticated Linq transcript speaker-label read, and the
signed Linq participant-change context path. Each consults only the human group
owner's projection while the owner still exists, remains unsuspended, and holds
current launch consent. The live roster and automatic read accept at most 16
canonical phone handles; the event path requests only the single normalized
changed handle. The enclosing group route owns admission, so these optional
overlays do not reinterpret the owner's current personal or sponsored billing
after the projection was validly enabled.

After proving the synthetic runtime is active, the automatic read resolves any
exact unique current room membership and its authorized `profile-name.v0`
snapshot. A connected room with no hosted-group row is an empty profile-
membership set, not a reason to skip owner-contact presentation. An exact
canonical phone with no member match, or one unsuspended match without a profile
name, may reach the owner-contact lookup; ambiguous or suspended matches remain
unnamed. A profile name therefore wins over a conflicting contact label.

Participant selection remains independent of durable `hasOwnMurph` activation.
Roster matches are exposed to the model as current-turn participant
`displayName` text. Automatic transcript matches keep explicit internal
`unverified-owner-contact` provenance but render to the model as
`Address-book name:`; participant-change labels remain weak
one-shot context. The stable group prompt treats these values as familiar names
for natural conversational reference without turning them into identity,
membership, consent, routing, profile, invite, signup, delivery, or effect
authority, and they cannot override a registered participant's Murph identity.
Failures omit optional text without changing the truthful roster, signed
participant-change fact, or accepted conversation. The full boundary, deadline,
cache, and rollout contract is recorded in
`agent-docs/product-specs/ios-address-book-advisory-names.md`,
`agent-docs/SECURITY.md`, `agent-docs/RELIABILITY.md`, and
`agent-docs/references/hosted-runtime-protocol.md`.

### Meal-photo capture

The iOS companion is the only owner of photo-library observation and on-device meal classification. A member explicitly enables the feature, and the companion considers only photos created after that opt-in; the hosted system never receives or scans the rest of the library. Foreground enrollment uses the member's first-party native session, while background uploads use a dedicated renewable bearer that grants only meal-photo upload and self-revocation. `apps/web` owns one enrollment row per member and hashed installation UUID. Schema-v2 identity mutations carry a positive signed-32-bit `authorityRevision`; the server accepts only a revision newer than that row's high-water mark, except that an exact replay of the current disabled revision is idempotently revoked. Identity revocation upserts a credential-free tombstone even when enrollment has not arrived, so a delayed lower-revision enable cannot restore upload authority. A higher revision is required for an explicit later re-enable. Existing schema-v1 installations remain on revision zero with their prior immediate enrollment, refresh, and revocation behavior, but schema-v1 identity mutations cannot cross a positive v2 fence. Every completed revision-zero revocation advances the same row's ID as its generation, so crypto preparation from before that revocation fails closed while a later foreground enrollment can explicitly restore authority.

Explicit foreground submission is a separate, narrower authority path. The
iOS companion may accept at most ten member-selected images from Apple's system
camera or Photos picker, sanitize them locally, hold them in memory, and upload
each only after the member taps Send to Murph. `POST
/api/device-sync/companion/meal-photos` uses the current first-party native bearer
and does not create, activate, or read an automatic-capture enrollment. Web
normalizes the caller's UUID idempotency key into a member-bound SHA-256 capture
id so the existing hosted wake contract and per-member mailbox dedupe remain
unchanged. It stores no manual queue or new product record.

After canonical import, an unconsumed manual capture (the server-owned
`meal-photo:manual:<captureId>` event identity) queues that same mailbox item
through the existing model-capable notification lane. The runtime constructs
an isolated, tool-enabled private turn to inspect and enrich the saved meal,
or ask for essential missing identity or amount. It retains the original meal
and a stable delivery identity across retries. The member is waiting for that
reply, so the foreground-causal selector owns its exact queued intent: chat input
arriving mid-estimation cannot strand it behind the background yield, and the
chat waits for the next pass. Automatic captures remain
import-only until a meal-related turn or closeout. Ordinary private meal
logging also recovers incomplete meals for the selected date before attempting
a complete daily card, while preserving nonnumeric tracking preferences.

No wire or storage schema changes are needed. Once a snapshot contains a
manual photo under `dispatch-assistant-notification`, the compatible runtime
is the rollback floor until those pending items drain; older runtimes reject
meal-photo execution. Existing foreground priority and model-usage admission
still apply, and import-only admission leaves estimation pending.
Existing Web and Worker capture producers remain compatible. Deploy the new
runtime and converge warm containers before relying on immediate estimation;
old importers still defer enrichment, and this change does not replay their
already-consumed submissions.

Schema-v2 enrollment is two-phase on that same row. Identity-authenticated `POST` prepares a complete credential at the requested revision with `activatedAt = null` and returns the existing bearer, idempotency secret, and expiry response shape unchanged. The foreground iOS app must durably save that credential before a bodyless scoped-bearer `PUT` activates it, and it enables background capture only after activation succeeds. Upload rejects a prepared credential. Exact-token activation replay is idempotent; activation and scoped bodyless `DELETE` serialize on the member lock and reread the exact current token, so activation followed by deletion ends revoked while deletion followed by activation fails authorization. Activation also locks any active Family membership and group access rows before rechecking consent and access. Family billing locks its owner and active roster members in stable order before changing those rows, so a sponsor or group access loss cannot commit between the activation guard and success and the existing owners cannot deadlock across member and sponsorship locks. A lost enrollment response or a delayed `POST` after trust-boundary teardown can therefore create at most unusable prepared state, never unknown upload authority. Revision conflicts report the current revision and active, prepared, or revoked state without returning credential material.

Web stores only hashes of the bearer and installation UUID plus an encrypted idempotency secret, validates a bounded metadata-free JPEG, and stages the bytes through the internal Cloudflare control client. Prepared and active enrollment rows have the complete credential triple; only active rows have `activatedAt`, while revoked rows retain neither activation nor credentials. Upload reads fail closed on prepared, expired, revoked, or incomplete state. The nullable revision-and-activation schema expansion deploys before fence-aware Web code. Revision-zero rows with a null activation marker remain active during rollout for old-Web compatibility. After the fence-aware deployment is live and prior Web functions drain, the contract migration marks those final legacy rows active, scrubs historical revoked credentials and activation, and validates the row-shape constraints. Only then may a schema-v2 iOS writer ship. Once a positive revision exists, fence-aware Web is the rollback floor. Each upload attempt owns a distinct staged object. Before the metadata-only mailbox append commits, Web prepares the existing ingress-root mailbox crypto outside the transaction, then locks the hosted member and any active sponsorship membership/group rows. Automatic upload rechecks the exact enrollment, active access, and historical launch consent. Manual upload instead rechecks the authenticated first-party session snapshot and canonical member binding, active access, and the same historical consent without projecting private identity fields or touching enrollment state. The direct route and any verified-email fallback are projected outside the transaction, then the exact raw routing owner rows are locked and compared after those final authority checks but before append; a change fails with the typed route-required conflict. Only database root revalidation, local authenticated encryption, authority reads, and the metadata append remain inside the bounded transaction. Both paths enter one shared staging, mailbox, wake, and cleanup owner. After durable acceptance, an inactive-runtime wake refusal does not reject the upload: the photo waits for access recovery. Other wake failures retain existing error handling. The first accepted mailbox item chooses the canonical object for exact duplicate attempts; losing or failed attempts delete only their own unclaimed object, while ambiguous commit cleanup first reconciles against the mailbox. Postgres, Temporal, and the hosted mailbox receive metadata only.

Conflicting meal-photo retries retain strict immutable payload binding. When the
existing encrypted envelope matches the authenticated member, event, and capture
ID, Web adds only the original capture ID and capture time to the existing 422
error as `error.details.captureReceipt`. It never replaces the original object
or appends another item. The same original item is re-signaled outside the
transaction before returning its receipt, and unclaimed staging is cleaned up.
No receipt is issued for another capture or an unavailable payload. This is
additive for published clients; deploy Web before an iOS reader that can restore
its Sent tile from that receipt. Receipt-less conflicts remain visible and
pending in the new native reader.

The post-drain credential-shape constraint is itself a database rollback floor because older Web revocation code retained credential columns on revoked rows. A positive schema-v2 revision independently makes older Web logically unsafe because it could ignore the high-water mark and reactivate a tombstone. Rolling back below the fence-aware deployment therefore requires a forward schema/code repair rather than an ordinary application rollback.

`apps/cloudflare` encrypts each staged JPEG into a private per-user R2 object. Object deletion derives the user-namespaced R2 path directly and does not require the user's encryption context to remain available. The metadata-only `meal-photo.captured` mailbox item wakes `packages/assistant-runtime`, which verifies the object's length and digest, imports one idempotent photo-only meal through `packages/core`, and schedules object deletion only after the workspace checkpoint succeeds. An automatic capture of a photo the member already sent Murph in a message adds no second meal: `linkUploadToMealWithSamePhoto` compares it with the photo on each meal Murph saved from a message in the ten minutes before to 24 hours after the capture. Each image is a 32×32 grayscale copy normalized for brightness and contrast, and every 4×4 block must agree. On a match, it writes the upload's `uploadId` onto that meal so the iPhone pairs its sent photo with it. Deferred photo files are fetched through the invocation's restored workspace materializer. A transient fetch failure retries the item instead of risking a duplicate, while a file that is gone for good, or any non-match, falls back to the ordinary import. The member's own send from the app is never linked this way. A linked meal holds the upload instead of the capture's `externalRef`, so a replay whose staged photo is already gone recognizes its meal by `uploadId` before it reports the photo missing. The R2 lifecycle rule makes staged meal-photo objects eligible for asynchronous deletion at 31 days, one day beyond mailbox recovery retention; successful imports still delete staging immediately after the checkpoint, and 31 days is not a guaranteed physical-deletion deadline. Neither the enrollment row nor R2 is canonical meal truth; the member's encrypted hosted workspace remains the canonical record.

That same canonical import, linked or not, ensures one ordinary Murph-managed automation for the member at 9:00pm local time; meal capture has no second automation opt-in and no meal-specific scheduler. Enrollment requires an existing active private iMessage or Telegram thread or a verified email target so that postcondition is deliverable, and each accepted upload carries that Web-resolved direct route in its private mailbox envelope. The first import uses the envelope route to create the automation, while later imports idempotently reuse the same automation record without another service lookup. A direct email occurrence re-resolves the bound member's current verified address through the existing signed Web-control boundary immediately before provider work, so replacement or revocation never leaves the saved address as delivery authority. Reconciliation authorizes runnable conversation or model work normally even when system lag is also present; a blocked model wake can still admit the existing import-only system mode. System-only import checkpoints the ordinary cron wake created by canonical import and then runs the ordinary post-checkpoint staging cleanup. An accepted meal capture qualifies as engagement under the existing 28-day iMessage outreach policy, equivalent to a direct inbound interaction; other channels are never paused by Linq inactivity. AI-usage authorization remains unchanged. At runtime the ordinary automation agent reads one bounded batch of same-occurrence retry evidence followed by the oldest captures that still have pending `photo` attachments. Every selected capture requires inspection. An inspected non-food, unconsumed-food, or pending repeat device stub without a member-written note is deleted through `meal delete` and its absence confirmed; surviving meals follow enrichment or observation, read-back, and review completion. A pending repeat of a meal with no attachment or `externalRef` merges instead: `meal edit` copies that meal's details onto the capture and `meal delete` removes the saved meal. `externalRef` is the capture identity and survives edits; `source` is host-owned, and any edit makes the meal `manual`. Member-written notes are preserved. Failed deletion fails closeout; retry refreshes canonical work and skips absent meals. Only captures from the scheduled occurrence local date may contribute to member-visible output; historical-only work ends silently after review, and mixed work excludes every historical capture from the current-date result. Eligible current-date work includes supported calorie and macro totals by default while still suppressing numbers in eating-disorder-risk, intuitive-eating, or number-sensitive contexts, and invokes the automatic-capture-only `meal remove-photo` command. An eligible closeout uses the same complete logged-so-far totals-only card when accepted targets are missing. Scheduled work never derives, proposes, changes, repeats, or activates goals; explicit interactive target-setting remains the sole proposal owner. Pending `photo` attachments are the work queue; reviewed full photos use `reviewed_photo`. `photoReviewedAt` supplies same-occurrence retry evidence without allowing a later thumbnail maintenance revision to requeue a meal. Legacy removed-photo revisions retain their existing fallback. `packages/core` owns the audited review mutation and the bounded `runMealPhotoMaintenance` job: it creates oriented, metadata-stripped JPEG thumbnails at most 640px on the long edge, retires full photos after the shared 90-day inbox-image window, and preserves thumbnail attachments while the meal exists. Immutable capture metadata controls expiry; historical records without it use original import time, never editable meal time. Media retirement writes metadata-only privacy tombstones and updates manifests atomically, preserving append-only history while removing image bytes. New thumbnail paths use `thumbnail-v2-<operationId>.jpg`: retries after rollback avoid previously retired identities, while receipt replay keeps the committed path. Meal deletion retires both variants. Runtime idle maintenance resumes backfill and expiry through existing retention wakes; missing original images remain unavailable.

Meal image bytes remain in encrypted vault snapshots and canonical receipts so ordinary CLI and model image reads work after cold restore. The existing media catalogue additionally owns thumbnail delivery. A new v2 descriptor starts pending before any remote effect. Its receipt-log status CAS durably publishes bytes, pointer and retry responsibility; restore replays all published receipts without uploading. Delivery belongs only to abortable idle maintenance after foreground work: select committed pending photo entries from the catalogue/cursor, validate canonical holders through interruptible event traversal, verify bytes, register the descriptor lifetime, then PUT and mark complete. Failed attempts consume the same budget and advance the persisted cursor, so a failing or stalled oldest item cannot monopolize later passes. Each invocation shares ten attempts and a two-second delivery deadline starting before preparation. Foreground wakes, shutdown and future projected assistant deadlines cancel discovery and every network continuation. An already-elapsed default wake does not shorten an admitted maintenance pass. An acknowledged status CAS retains the earliest real retention deadline or hourly retry before effects, including pending-only recovery. The ordinary full checkpoint saves completion and cursor. Exact-identity receipt replay preserves saved completion; legacy filenames without the marker stay settled. The shared descriptor reader preserves explicit pending markers for every photo family; thumbnail-v2 filenames also reconstruct legacy pending intent.

The runtime-state catalogue reader owns validation for image, video and cold-ingest
descriptors, including `raw/measurements/**`. Malformed descriptors fail closed;
publication cannot rewrite them away. Explicit pending markers apply to every
photo path. Legacy absence still means settled except for thumbnail-v2, whose
filename implies pending. Receipt recovery carries that interpretation and does
not regress an exact matching settled reference to pending.

Photo preservation is independent of upload eligibility. Canonical raw manifests
retain measurement evidence even after event deletion; meal photo retirement
replaces that authority with a privacy tombstone. Checkpoint reconciliation never
prunes measurement raw evidence and prunes meal photos only on a canonical privacy
tombstone; missing, disagreeing or unreadable manifests preserve the object.
Read authorization accepts one or more agreeing manifests, but rejects any
tombstone or identity disagreement. Core closeout and validation
may resolve absent bytes through a settled, unexpired descriptor only when its
path, hash, size, media kind and canonical owner match. Local bytes still undergo
local integrity checks and cannot be overridden by a descriptor.

During checkpoints, the producer discovers verified local image attachments on
live meal and measurement events after seven days. The raw directory owner must
match the event supplying the lifetime; secondary references cannot extend it
or recreate detached upload intent. Unprovable manifests leave bytes inline
without blocking the checkpoint; cancellation still propagates. Meals require
a thumbnail and an established `photoCapturedAt`; full-photo expiry remains that capture
instant plus 90 days. Measurement age uses `recordedAt` and objects do not expire.
Discovery writes pending descriptors with bytes still inline and performs no
photo registration or PUT. Newly discovered IDs are denied to the warm uploader
until the exact checkpoint is accepted; a rejected or ambiguous checkpoint does
not release them. Cold restore derives eligibility from the committed catalogue.
The accepted checkpoint retains an hourly idle retry while pending entries have
fewer than five persisted `uploadAttempts`. Only the first selected entry of a
fresh delivery window increments that counter with the cursor up front, so
stalled preparation pays. Selected entries run in plain rotation order. Later
entries are charged and rotate the cursor only after a recorded media write
failure; window cutoff costs them no attempt. Proven canonical tombstones skip
lazy shared holder discovery and take their turn in rotation, with pointer
removal still requiring DELETE acknowledgement. Their cleanup wake does not
depend on the attempt counter. Measurement paths and
identity read doubt still require discovery. Exact-identity receipt replay
preserves the counter. Exhausted entries remain pending and inline and can still
run on ordinary idle passes, but do not arm dedicated retry wakes unless a canonical
privacy tombstone proves cleanup is owed. Media write and raw-manifest identity
failures retain the bounded retry policy; other maintenance errors, including
stale authority, propagate and stop the pass.
Existing thumbnail-v2 intents continue to use canonical receipt durability.

The bounded idle owner settles uploads; a later checkpoint records settlement
and excludes only settled descriptors matching current canonical artifact
identity, including delivered thumbnails. A cleanup pointer cannot exclude a
retirement tombstone or replacement file; uncertain identity keeps bytes inline.
On first observing retirement, reconciliation retains the photo cleanup pointer
with `retirementPending: true` and fences its ID until that exact checkpoint is
accepted. Outstanding retirements schedule an hourly cleanup wake; its later
publication deletes the object and drops the pointer. A media write failure
during that DELETE retains the pointer and wake while unrelated changes still
checkpoint; cancellation and authority rejection propagate. Cold restore preserves the marker as evidence that the tombstone was accepted;
rejected checkpoints cannot release retirement. Marked identities never exclude
vault bytes. Inbox, capture and cold-ingest pruning retain their own policy.
Receipt payloads still include local meal and measurement bytes. Deploy the PR 3
preserver reader to every runner before enabling this producer. After the producer
has run, a rollback to #4641 loses the acceptance fence: a meal photo the member
deleted in a checkpoint that is then rejected may not return with the restored
meal. Prefer fixing forward.

An obsolete pending photo descriptor is handled outside the snapshot lock: register its exact metadata with an already-due finite expiry, then retire without PUT. An ordinary registration failure still permits retirement, while cancellation or owner loss stops further effects. Keep the pointer until retirement is acknowledged; finite registration alone is not completion. Existing finite-resource sweep covers a crash between registration and retirement. Snapshot reconciliation retains pending pointers and saves newly prepared plus existing cleanup pointers before pruning other media, so a failed deletion cannot forget another upload. Terminal retirement is never relaxed. Old-runner rollback restores the former precommit-upload and failed-prune bugs and is not a safe cleanup rollback floor. The owner-authorized Meals API derives the same path/hash/size/kind identity and mints five-minute thumbnail capabilities without waking a runner. A replica can expose a thumbnail URL before deferred bytes are ready; GET may return 404 until idle recovery. Full-photo expiry is independent of thumbnail delivery. Account deletion uses existing encrypted-object cleanup.

Scheduled managed meal closeout checks that same canonical work queue before
model entry, requesting one item with the occurrence instant and occurrence
local date. The query projection applies capture eligibility and retry-first,
oldest-photo ordering before its SQL limit, so the probe materializes at most
one meal. An empty result skips inference and delivery through the existing
cron precondition and advances the normal schedule. Retained historical photos
and same-occurrence removal revisions keep the ordinary model path eligible;
read failures use existing cron retry handling. Explicit manual runs bypass
this automatic suppression. No additional persisted queue or marker is used.

The scheduled morning Journal connected-context pass uses the same precondition
path when the active/paused non-maintenance reminder inventory is empty and
preparation proves capture is globally opted out or no eligible accounts remain.
Stale accounts and uncertain reads keep the model turn eligible. The admission
check reuses preparation's result; it never repeats the account list. Manual
runs bypass idle suppression and still use prepared acquisition.

### Clinical Records retrieval

Clinical retrieval ownership is intentionally split across existing layers.
`apps/web` owns provider directory facts, encrypted OAuth credentials, same-base
FHIR pagination, opaque cursor/request replay, run state, and the signed
read/fetch/outcome routes. Its durable system-mailbox handoff is exactly
`{runId, generation}` and uses the existing per-user Temporal workflow.
The member/provider connection retains at most eight immutable snapshots,
preserving every canonical raw reference without another retention service.
`apps/cloudflare` supplies only the typed signed-web-control transport adapter.
`packages/assistant-runtime` performs finite preemptible background iteration,
resuming from the vault-owned operational checkpoint after preemption. The
runtime contract carries only the frozen query slices and completed-slice
references. The v4 checkpoint and v3 manifest preserve that same grouping.
Only the external importer reads legacy v2 manifests; hosted legacy descriptors,
cursors, duplicate completion lists and outgoing next-link metadata are gone.
Query-aware page
requests, opaque cursors, durable request claims, and terminal outcomes bind
the frozen query-scope and slice identities so they cannot be swapped across
the same resource type. Epic's default policy expands 24 reviewed automatic-distribution queries
from 16 granted FHIR resource permissions. The full 40-query/17-family catalog
requires a default-empty provider-ID flag and a separate hospital-approved
client. Web checks that selection at OAuth start/callback and gates restricted
page/document egress against the current provider flag. The registration matrix
is owned by `agent-docs/references/epic-automatic-distribution.md`. New plans use whole-family
slices without client date cutoffs; already-frozen bounded plans retain their
original windows. Supporting document reads use run-bound Binary tickets and
the bounded patient-bound Media bridge, without general dependency traversal;
resource families without a canonical mapper still enter the patient-bound raw
evidence and explicit-review path. Then
`@murphai/vault-usecases/clinical-records` revalidates the web-owned current run
immediately before atomically committing immutable raw pages and the retrieval
manifest, and again before lazily invoking
`@murphai/importers/clinical-records` and core canonical writes. Raw FHIR page
bodies live only in the user vault's bounded operational checkpoint, final raw
evidence, and encrypted hosted workspace snapshot; they never enter assistant
session state, Postgres, Temporal state, the mailbox pointer, hosted logs, or
model context.

Downloaded document evidence has a separate enrichment boundary: the runtime
supplies bounded text or one rendered page to confined read-only extraction,
then the canonical owner applies frozen proposals as described in Hosted
Clinical Records. Raw FHIR retrieval and document model extraction therefore
retain separate data and mutation contracts.

Current hosted external-data lookup boundary: `apps/web` owns read-only product label lookup on `/api/foods` and `/api/supplements`, authenticated by the shared server-to-server `MURPH_DATA_API_KEY`. The shared labels database is configured by `MURPH_LABELS_DB_URL`, and both `/api/foods` and `/api/supplements` require it; `MURPH_SUPPLEMENT_DB_URL` is not a runtime fallback. Deployments must configure `MURPH_LABELS_DB_URL` before serving label lookup routes. The `foods` table stores USDA/FDC rows, and the `supplements` table stores DSLD, DailyMed, and official brand-site label rows; each row carries `data_origin`, `data_origin_id`, `data_origin_url`, `data_origin_priority`, optional `serving_grams`, and a `canonical_key` used to dedupe alternate records for the same label/product at query time. `data_origin` is the source type, such as `usda_branded`, `dsld`, `dailymed`, or `brand_site`, not a brand name. Query results use source-qualified ids such as `fdc:<id>`, `dailymed:<id>`, or `blueprint:<handle>` when a source prefix is needed, while API payloads expose provenance through `dataOrigin` and `dataOriginId` and include the stored source label JSON for search and exact lookup results. Product contaminant observations from sources such as PlasticList, NYC DOHMH, King County, and Pure Earth live in `product_tests`, with concentration limits and broad screening guidance in `contaminant_thresholds`; source-only observations keep source product identity without creating label rows, and label responses attach contaminant summaries only for rows linked to the exact selected `food_id` or `supplement_id`, including bounded raw observations plus threshold-exceedance alerts where comparable. Daily-exposure guidance can be scored at read time from the selected label's `serving_grams`, but the lookup layer never infers contaminants from names, brands, ingredients, tags, categories, or fuzzy matches. Hosted runtime callers reach label lookup through the fixed internal `murph-data-api.worker` host; `apps/cloudflare` injects the data API key during allowed `/api/foods` and `/api/supplements` `GET` egress and bounded batch-search `POST` egress, and `packages/cli` exposes those paths through `food search-labels`, `food search-labels-batch`, `supplement search-labels`, and `supplement search-labels-batch` without local key access.

Private food-name search bounds indexed matches before similarity scoring,
canonical-key deduplication, and window sorting. A literal-equality btree lane
admits up to 250 exact names without SQL-pattern semantics, an unordered GIN
lane admits up to 10,000 full-text matches without sorting the whole match set,
and no query orders the whole catalog by name distance: on the live catalog
that scan exceeds the labels database statement timeout. A full-text set that
reaches its cap is ranked as admitted, together with the exact names. When FTS
finds nothing, typo recovery admits the 1,000 nearest names that pass the
whole-name similarity threshold, with that threshold as the GiST index
condition so the scan reads only eligible names. Strict-word recovery runs
only when no whole name is similar; it admits up to 1,000 strict-word matches
unordered and does not promise exhaustive strict-word recall. Whole-name
matches therefore always outrank strict-word matches.
Canonical-key deduplication happens only after those bounded admissions.
The full-text admission preserves representative choice and canonical
diversity across the established 5,000-row boundary; typo recovery ranks only
within its nearest-name bound, which a larger group of identical names can
fill.
Ranking is deterministic
within the admitted set rather than exhaustive across the full food catalog.
Private food ranking favors query terms covered by the name and brand and
scores that compact identity rather than the extended catalog search text.
Exact-id and UPC lookups retain their direct indexed paths;
supplement generic search retains its pre-existing
ranking and candidate contracts. Existing labels databases must receive the
foods name-rank and exact-name-rank indexes before this private-food query shape
is deployed.

Each product-test observation may preserve evidence and sampling context,
sample or lot identity, result bounds and qualifiers, analytical limits, and
the raw reported product identifier. Only checksum-valid GTINs enter the
canonical UPC field. Private label lookup exposes this additive metadata so a
regulatory finding or sampled
package is not presented as a timeless product claim. One-time acquisition,
reconciliation, and remap tooling is operational research rather than deployed
application code.

## Canonical Memory Demographics

`bank/memory.md` owns constrained Identity records for `Date of birth: YYYY-MM-DD`,
`Birth year: YYYY`, `Age: N (as of YYYY-MM-DD)` and `Biological sex: female|male`.
Contracts owns their resolver, validator and formatter; core applies sparse
patches under the existing memory lock in one audited canonical write. Omission
preserves a field; null clears it (a birth clear removes every birth basis).
Generic upsert/update uses the same policy, rejects malformed replacements or
section moves, and forgetting removes that recognized kind, including duplicates.
A newer statement supersedes an older, less precise one: a supplied year
replaces dated age, a stated age replaces a bare year, and a DOB replaces both.
An agreeing existing DOB is preserved without a mirrored year, and a stated age
must agree with a saved DOB within its one-year window.
Gender and arbitrary prose never supply biological sex or a birth fact.

DOB and explicit years are exact. Dated age derives an approximate year from the
source statement date, with the expected one-year uncertainty. Duplicate or
malformed recognized records remain unresolved. Each unaffected field can still
resolve. Missing memory is known empty. An unreadable or structurally invalid
memory document projects as unknown (no field), so it never stops the replica's
numbers, meals and labs from refreshing. The revision hashes only recognized records
and their metadata, never unrelated memory or the replay marker; it is an input
fingerprint, not a compare-and-swap token or statement chronology.

Generation 18 Browser Vault core carries only the resolved fields and revision.
The runtime reads them through core and includes their fingerprint in all three
source stability checks (before build, after build, before publication). Memory
remains `querySource: "none"`. Numbers omits revision and never exports DOB
month/day or memory text. Null fields mean absent in this saved snapshot, with
ordinary eventual convergence and no wake on reads; a null `demographics` means
unknown, and Numbers keeps its existing empty and stale fallbacks.

Native `demographics.set` uses the existing encrypted member-action mailbox.
Both reference and decoded projection must be generation 18 or newer at
admission. Native session, active access and current consent remain authoritative.
The client retains actionId, requestedAt and payload for retries; collisions
return 409. The core write atomically retains one last action ID, payload digest
and terminal status in memory frontmatter, preserved by generic and chat writes.
The serialized mailbox retains that request until its post-checkpoint outcome,
so exact replay returns the original status without reapplying over a later chat
correction. New statements apply in canonical write order. A statement that
would leave birth facts in conflict (a year or age against a saved DOB) changes
nothing, returns `rejected / demographics_unresolved`, and leaves the DOB to an
explicit correction. Native outcome reads use `readMemberActionStatus`;
Messages credentials retain their workout-only admission scope.

Deploy compatible memory/outcome readers first, then the generation-18 producer
and consumer together, then native Web adapters and the client. Retain the new
memory frontmatter decoder, action decoder, rejection reason and consumer as the
rollback floor while their canonical documents, mailbox items or snapshots exist.
There is no profile table, new retry ledger, importer promotion, or LLM backfill.
Wire contracts live in [iOS Meals and private numbers](agent-docs/product-specs/ios-meals.md#private-numbers).

## Trust Boundaries

- Linq production-canary reset and outcome share one GitHub Actions OIDC verifier with fixed workflow, repository, branch, event and audience claims. Only destructive reset consumes an issuer-namespaced `jti` hash through the existing internal-request nonce store until token expiry; its fixed service identity survives canary-account deletion. Read-only outcomes do not consume tokens. The controller requests a fresh token for each HTTP request, so long observations never restart reset or provider sends to refresh auth. The Web static bearer remains a configuration-gated rollout bridge only; see Security and `agent-docs/operations/live-provider-canaries.md` for claims and removal order.

- Web owns four authenticated, staggered hourly Vercel retention routes instead of one cross-domain sweep: nonce retention at minute 5, ordinary primary-database retention at minute 20, external account/computer provider cleanup at minute 35, and runtime-signal plus diagnostic-log maintenance at minute 50. Only the nonce route has an 800-second duration; the other three are capped at 300 seconds. No route invokes another owner, so a Kernel/browser, account-provider, runtime-signal, or diagnostic-database failure cannot prevent callback nonce catch-up.
- Every verified Cloudflare-to-Web execution callback consumes one SHA-256 nonce row with a single primary-Postgres insert. The `nonce_hash` primary key is the replay linearization point: one concurrent exact nonce wins and every exact-nonce conflict replay loses. A raw-query uniqueness failure from the PostgreSQL adapter is also a replay rejection only when its SQLSTATE is `23505` and its constraint fields are exactly `nonce_hash`; this covers concurrent unique-index rebuilding without retries, additional statements, or swallowing unrelated database failures. The insert uses the database clock to refuse a delayed first admission after the callback's inclusive expiry boundary while retaining that row as a replay tombstone. The callback path owns no expiry sweep, transaction callback, or application-visible lock orchestration. The dedicated nonce-retention route finishes the small browser-assertion nonce lane before selecting strictly expired callback nonce rows in `expires_at`, `nonce_hash` order, locking at most 5,000 candidates per statement with PostgreSQL `FOR UPDATE SKIP LOCKED`, and deleting those exact rows in the same statement. Callback nonces alone use a 100-times-higher max-batch ceiling to drain sustained control-plane volume; browser assertion nonces and all ordinary retention categories keep the shared four-batch ceiling. A caught-up hour stops after the first short batch. Account deletion independently retains its per-member nonce delete.
- Short-lived hosted control-plane creation is likewise cleanup-free. Connected-app intents, unbound sensitive-action challenges, device-connect intents, device OAuth sessions, Clinical Records connect intents, and Clinical Records OAuth sessions are created or consumed only through their exact owner rows; an exact expired read or consume fails closed. A member-bound device OAuth consumer reads only an owner hint before its transaction, then locks the member before the exact state row and revalidates the owner; credential replacement and account deletion use the same member-before-state order. An unowned device state and a Clinical Records OAuth consumer lock only their exact state row before classification. If retention removes an expired unconsumed device state before the callback obtains its row lock, the locked reread fails missing rather than fabricating replay or provider authority. Public expiry is not terminal ownership: consumed device OAuth claims remain with exact callback finalization and recovery, while consumed Clinical OAuth claims remain until no incomplete linked connect intent exists. Started connected-app, device-connect, and Clinical Records intents retain their exact completion row for one bounded 30-minute continuation grace. The ordinary control-plane retention route serially claims only owner-dead expired rows from each expiry-indexed table in expiry-and-primary-key order, under a smaller control-artifact batch and max-batch ceiling, with PostgreSQL `FOR UPDATE SKIP LOCKED`. The unbound sensitive-action lane uses a partial expiry-and-token index so durable approval history cannot enlarge its transient claim scan. Overlapping retention runs skip already-claimed mailbox, Linq diagnostic, session, and transient-control rows instead of waiting or repeating work. Approval-backed sensitive-action rows stay outside this transient cleanup because their approval lifecycle remains authoritative.
- Canonical vault storage is file-native under the vault root.
- Human-facing truth lives in Markdown documents such as `CORE.md`, journal pages, and experiment pages.
- Canonical markdown writes now reduce to one shared `packages/core` document seam with three target shapes only: singleton documents (for example `CORE.md` and `bank/memory.md`), slugged documents (for example `bank/automations/*.md`, `bank/experiments/*.md`, and registry-backed bank records), and dated documents (for example `journal/YYYY/YYYY-MM-DD.md`). Typed singleton JSON documents such as `bank/preferences.json` remain canonical too, but they stay out of the markdown seam on purpose.
- Experiment storage is a closed ownership boundary: direct `bank/experiments/<slug>.md` files are the only canonical experiment documents, direct `bank/experiments/outcomes/*.json` is the only reserved machine-output lane, and query/assistant readers do not recurse beneath the experiment bank. Durable experiment media belongs to capture-owned `raw/captures/**`. The explicit dry-run-first repair accepts a supported legacy media file only when its boundary-safe, byte-exact full `bank/experiments/...` path appears in exactly one direct canonical experiment document. Basenames, relative or encoded paths, substrings, case or Unicode normalization variants, and multiple-document owners do not qualify; any residual alternate spelling blocks apply. The repair copies and verifies each candidate through the capture owner, replaces only those proved full-path literals with the canonical capture path, then atomically quarantines and verifies both the inspected note bytes and legacy media bytes before replacement or deletion. Concurrent edits, unsupported files, or incomplete proof leave the legacy source in place.
- Canonical mutation concurrency is resource-scoped. Core mutations must acquire the exact canonical file resources they intend to read or rewrite before any read-modify-write work starts, hold those locks through commit or rollback, and only fall back to the coarse vault-wide canonical write lock for legacy or unclassified flows. Disjoint exact-path writes may proceed concurrently, while any shared singleton file or shared monthly JSONL shard remains an intentional serialization point until its storage shape changes.
- Machine-facing truth lives in append-only JSONL ledgers for inbox captures, events, display-grade metric samples, explicit raw/debug samples, and audit records, with inbox capture intake canonicalized first through `ledger/inbox-captures/**`. Device observation events distinguish raw sample, compact summary, and derived-fact grain so dense telemetry admission does not depend on default query/search visibility.
- Raw imported artifacts are immutable once copied into `raw/`, and they now live under owner-scoped directories derived from the owning canonical record or import session (`kind` + `id`, plus a partition only for batch families such as device/sample/workout imports). Dated media captures use the same owner-scoped raw path under `raw/captures/**` while staying durable as tagged note events rather than a separate medical record family. Each raw import directory keeps a `manifest.json` sidecar that records the same explicit owner metadata used to resolve the on-disk path, while normalized device/provider API snapshots continue to live under `raw/integrations/**`. Lookup-backed generated-image captures may also write a portable retry lookup in the compact index at `derived/captures/generated-image-lookups.json`; those capture events are immutable after creation except for `deleteEvent`, so the lookup can resolve the original event shard and raw media without scanning while still treating a tombstone as deleted. Hosted snapshot and receipt publication externalize raw inbox and generated image/video payloads through owner-scoped hosted media references before omitting those bytes from portable archives and hosted receipt payload artifacts; selected restore uses the hosted media reference materializer. Its shared engine port uses root-qualified result keys and authoritative unavailable reasons; cancellation and owner loss propagate as invocation failures. Meal and measurement photo reads require the current canonical manifest identity, rechecked under the canonical write lock after remote retrieval; retained cleanup pointers never authorize restoring retired bytes. Expiry evicts only local bytes matching the referenced hash and size. `raw/inbox/**` media bytes are the scoped privacy exception: image bytes can be retention-expired after 90 days, video bytes after 30 days, and audio bytes after 14 days by an append-only retention ledger, while documents/PDFs and explicit promoted owner paths remain durable.
- Hosted canonical media publication is additive until receipt acknowledgement: upload/register needed references while preserving previous catalogue entries and objects so a failed write can roll back safely. Snapshot publication alone reconciles committed holders and reclaims obsolete media while holding the canonical write lock. Both paths share candidate preparation and the same retention policy.
- Raw-artifact repair helpers must stay explicit and proof-driven. `packages/core` keeps tested wearable storage repair primitives that may compact legacy payload-bearing wearable receipts, tombstone derived canonical-record artifacts, report legacy dense sample-debug ledger candidates without deleting them in v1, and tombstone dense raw provider timeseries only when an operator explicitly asks for dense raw pruning or the hosted device-sync runtime runs its bounded post-drain retention step. Each repair must prove manifest byte/sha state, preserve durable product facts, update raw manifests when raw tombstones are written, and emit metadata-only `vault_repair` audit entries; the hosted path must use the named core dense-prune primitive with recent dense raw excluded, bounded file/byte budgets, and metadata-only runtime logs. There is no separate hosted cron, generic raw delete API, or content-addressed raw store for this repair lane.
- Wearable provider timeseries should not be retained as full provider sample arrays by default. Product, assistant, and CLI wearable summaries consume compact summary observations, derived facts, or display-grade metric samples; any timeseries-derived product fact must come from an explicit importer/projector step that reduces provider samples in memory and persists only compact evidence. Junction preserves its existing daily facts for `glucose`, `blood_oxygen`, and `stress_level`, and adds exactly one deterministic 24-hour feature envelope and one measurement of queryable derived facts per source/day. The envelope uses capped-gap estimated coverage and capped episode summaries, so it never represents discrete samples as clinically exact duration. Only rows with a provider-supplied clock enter temporal derivation; date-only rows remain in the established daily aggregates and produce a zero-coverage envelope with no invented hourly, overnight, rate, peak, or episode facts. Dense reconcile and direct-resource jobs share the existing closed-calendar-day importer as their only owner; precise resource windows cannot emit a partial day under a complete-day identity. Every scheduled reconcile refreshes the latest globally closed provider date for the six fidelity resources, while the account's existing UTC-day gate retains the broader seven-day correction sweep across all configured resources. Sparse Junction `caffeine`, `water`, and `mindfulness_minutes` intervals retain one exact-start canonical measurement with start/end qualifiers and one compact per-record evidence part in addition to their existing daily sums. Their direct-resource jobs keep precise windows but emit intervals only, then use the canonical import receipt's provider-local day keys to refresh each closed corrected date through the calendar-day path; that path alone writes daily sums, so UTC-normalized execution windows cannot select the wrong provider date and partial set growth cannot freeze or conflict with the completed aggregate. Date-only fetches retain the complete provider-local calendar response rather than applying a UTC post-filter, and publication waits until that date has closed at UTC-12, the latest admitted civil offset. Daily sums and dense feature envelopes are complete collection facts, so they do not borrow a maximum child-row revision as a resource/day version; serialized complete-calendar imports reconcile non-empty set growth or removal through the canonical event spine, and exact replays collapse. An empty provider collection emits no aggregate tombstone and therefore does not delete a previously published fact. Explicit provider revisions remain attached only to stable sparse interval identities: one versioned interval may migrate its pre-versioning baseline, stale revisions cannot overwrite newer facts, and changed unversioned or equal-revision bodies fail closed without another state owner. Both seams fail closed at explicit response, source/day, and normalized-output bounds, preserve source/local-day provenance, and never write raw dense samples. Junction `note` is a sparse product input: the importer keeps normalized dated tags on a kind-stable neutral `note` spine with compact evidence and drops the free-text value before raw snapshot retention. The neutral external-reference facet is distinct from the legacy per-tag intervention facets, so existing event kinds are never rewritten in place. Note-history policy generation 2 introduced one bounded semantic reimport for sources covered by the legacy intervention normalizer; query excludes the recognizable legacy rows while neutral replacements arrive. The fixed 180-day rollout advances note to generation 3 without changing those canonical semantics. The existing resource-job payload freezes the admitted generation across continuations and retries: unversioned persisted work remains v1, older work may still import safe facts, and only a terminal chain matching the current package policy can certify current coverage. The package-owned extended set remains exactly 13 resources: 12 schedule-time coordinates per semantic source plus independent source-first blood pressure. Its fixed 180-day initial horizon is independent of the generic 14-day bounded setting, its active-key lookup remains capped at 33 by 12 (396), and the existing `m2` envelope treats valid pre-rollout `m1` coverage as stale while future envelopes remain opaque. Sparse body-composition and metabolic resources outside that set retain the generic bounded history owner. Dense raw retention remains a legacy/debug cleanup lane for already-written high-volume timeseries roles; sparse product facts retain only canonical observations and compact evidence.
- Wearable provider timeseries should not be retained as full provider sample arrays by default. Product, assistant, and CLI wearable summaries consume compact summary observations, derived facts, or display-grade metric samples; any timeseries-derived product fact must come from an explicit importer/projector step that reduces provider samples in memory and persists only compact evidence. Junction's contracts-owned policy admits bounded daily aggregates, compact UTC-hour features, sparse readings/events, note tags, and two bounded dense-resource projections; optional resources stay disabled until exact code-owned opt-in, and the production provider assembly owns one fixed 26-resource addition that member or environment overlays cannot alter. Grouped provider arrays never become canonical evidence, and the importer does not invent coverage metadata. Junction blood-oxygen and stress temporal features follow the same boundary: only a complete, closed vault-local source day may replace the bounded derived feature facets, while precise windows and webhook imports retain ordinary facts without temporal authority. Temporal reduction keeps only compact scalar evidence and never timestamps or sample arrays. Junction body-composition and metabolic resources keep strict resource-specific timestamp and unit identities, canonical sparse observations, and compact evidence; `weight` remains in the 13-resource extended set while `fat`, `body_mass_index`, `lean_body_mass`, `waist_circumference`, `carbohydrates`, and `insulin_injection` remain under the generic bounded horizon. Junction `note` keeps normalized dated tags on a kind-stable neutral note spine and drops free text before retention; its payload freezes the admitted history generation. `fall` remains a sparse alert fact. `electrocardiogram_voltage` reduces at most 100,000 one-day samples into 64 compact recording measurements; dedicated `workout_stream` processes at most 32 indexed workouts serially with 100,000 points each. Each feature uses its own deterministic measurement identity, so it cannot replace the richer ECG summary or workout session. Neither path retains waveform or stream arrays. Dense raw retention remains a legacy/debug cleanup lane for already-written high-volume timeseries roles.

- Audio/video transcript outputs under `derived/inbox/**` are rebuildable and never canonical health facts. They may survive an earlier raw-media byte pass, but the owning inbound message-content pass deletes them at the receipt-plus-30-day deadline. PDFs, documents, CSVs, and other inspectable attachment files follow their existing raw-inbox lifecycle unless a user or importer creates durable promoted artifacts; they are not reclassified as message-body text by this policy.
- `bank/library/**` is the stable health reference layer for durable shared entities such as biomarkers, domains, protocol variants, and source artifacts.
- Model-authored compiled knowledge pages under `derived/knowledge/**` are the separate non-canonical, rebuildable personal wiki layer that synthesizes local vault evidence and saved research notes without becoming a second source of truth. `derived/knowledge/index.md` is the content catalog, `derived/knowledge/log.md` is the append-only write log, and `derived/knowledge/pages/*.md` stores the assistant-authored pages themselves.
- `vault-cli knowledge show` returns the complete rendered body, metadata, and exact file revision digest once; `--raw` additionally includes the stored Markdown with frontmatter. Internal knowledge reads retain that Markdown for compare-and-set writes. Optional absence and degraded-page handling use the same existing knowledge owner.
- Inbox runtime state is split between a rebuildable local projection under `.runtime/projections/inboxd.sqlite` and durable promotion/config JSON state under `.runtime/operations/inbox/*.json`; the projection remains rebuildable from canonical inbox capture records, raw inbox envelopes, and inbox attachment retention records.
- Assistant channel identities, delivery thread bindings, and channel credentials remain non-canonical runtime concerns; transport credentials stay in operator or hosted-platform environment boundaries and never belong in the vault.
- Query runtime state is local-only under `.runtime/projections/query-{entities,metrics,wearables}.sqlite`, is rebuildable from canonical query-visible vault evidence, and remains strictly read-only relative to canonical writes. Dense provider telemetry does not enter the default query/read/browser/assistant model: generic `ledger/samples/**` shards are explicit import/debug ledgers, while `readVault()` and `readVaultTolerant()` materialize sparse canonical product records plus display-grade `ledger/metric-samples/**`. Browser-vault refresh instead reads one strict canonical snapshot and derives its compact metric projection in memory without reading, rebuilding, or mutating that SQLite projection. Dense metric rows remain lookback-bounded, while sparse lab history uses a dedicated all-history browser projection derived only from collapsed live canonical test events; it preserves structured result facts needed for measured-biomarker history without adding raw reports, notes, raw references, or external identifiers to the browser replica. `readVaultRawTolerant()` is the explicit repair/debug source hydration path and bypasses default projection filtering. In `readVault()`, `family: "sample"` means display-grade `kind: "metric_sample"` product facts only; it must not be used as a signal that generic raw sample telemetry is back in the default read model.
- Dashboard Settings, Connect, and Records pages have no Browser Vault consumers
  and do not initiate encrypted health-replica loads. They use the existing
  disabled provider to clear decrypted warm state; returning to a health-data
  route requires fresh session authority. Ops routes retain their prior behavior.
- Biomarker knowledge, canonical lab records, metric definitions, and shared
  query APIs remain available to the assistant and other consumers. The website
  has no Biomarkers route family, generated biomarker page projections, or
  browser-only biomarker display selectors. Raw lab replica rows and export
  remain supported; presentation-only grouping and status inference are gone.
  Experiment sentiment uses the compact runtime desired-direction artifact,
  derived directly from canonical Health Commons entities.
- Journal is a query-owned Browser Vault projection over canonical events and metric points. Journal groups linked records for display without writing daily summaries or a second health-data store. Note timing and icon choices use existing canonical tags and a shared contracts catalog. The website Journal timeline is retired; `/journal` and `/history` redirect to Home. Native clients continue reading the saved Journal projection through the companion API without waking the runtime. Browser Vault generation 11 makes the Journal projection part of the core shard while keeping legacy replicas readable until the normal generation refresh replaces them.
- Durable local runtime state is split explicitly: `.runtime/operations/**` holds non-canonical operational state, `.runtime/projections/**` holds rebuildable indexes/projections, and `.runtime/cache/**` plus `.runtime/tmp/**` stay ephemeral. Canonical vault evolution is a separate seam in `packages/core`: `vault.json`, `CORE.md`, and any future canonical record-shape changes stay there, and non-current `formatVersion` values fail closed while `.runtime/projections/**` stores remain rebuildable and never carry canonical migration authority. `vault.json` itself stays minimal and instance-owned: it stores only `formatVersion`, `vaultId`, `title`, `timezone`, and `createdAt`, while layout paths, shard patterns, and id-prefix policy remain code-owned runtime contract details. Portability is a second explicit axis on top of that taxonomy: runtime paths are either `portable` or `machine_local`, and operational state defaults to `machine_local` unless a more specific classification says otherwise. Device sync runtime state is machine-local under `.runtime/operations/device-sync/state.sqlite`, and Murph's daemon launcher state/logs plus separate private managed control-token and encryption-secret files live under `.runtime/operations/device-sync/`; the control bearer may rotate with daemon lifecycle, while the encryption secret is stable for stored OAuth credential decrypt. Encrypted provider tokens, OAuth sessions, and webhook/reconcile cursors never belong in the canonical vault. Portable operational examples include canonical write-operation receipts and inbox promotion ledgers that must move with the vault's recovery/idempotency context. In the hosted lane, `apps/web` Postgres is the canonical owner of hosted member identity, routing, billing, email authorization, legal consent events/grants, device-sync authority, the hosted AI usage ledger, usage-credit purchases and append-only entries plus their bounded member projection, the anonymized hosted assistant-runtime issue table, anonymous-by-default hosted product-feedback rows, encrypted hosted mailbox rows, hosted workspace checkpoint metadata, hosted computer-use profile/run/handoff state, and redacted hosted runtime logs/status. The product-feedback callback remains authenticated and member-bound for write authority, but the ordinary route discards that identity before persistence; its deterministic id is derived only from the opaque runtime idempotency key, and nullable member linkage is server-controlled rather than model- or payload-selectable. Cloudflare may use narrow signed web callbacks for execution-time device-sync snapshots, computer-use commands, and product-feedback recording, but it is not a second product control plane or a durable device-sync/browser mirror. Hosted onboarding billing refs, legal consent rows, queued Stripe receipts, webhook receipts, mailbox rows, workspace checkpoint metadata, hosted computer-use rows, hosted AI usage rows, usage-credit purchases and entries, hosted product-feedback rows, and anonymized assistant-runtime issue rows in Postgres are operational or idempotency state only, not canonical health truth. Mailbox import watermarks, assistant channel enablement state, outbox truth, turn revision, and runtime timers live inside the encrypted hosted workspace checkpoint owned by the restored local runtime, not in web-visible run rows.
- Local assistant runtime state is non-canonical under `vault/.runtime/operations/assistant/**`, including sessions, transcripts, outbox/receipt artifacts, diagnostics, status, and other execution residue. Durable user-facing memory, typed preferences, compiled wiki pages, and scheduled prompt configuration do not live in assistant runtime state; they live under `bank/memory.md`, `bank/preferences.json`, `derived/knowledge/**`, and `bank/automations/*.md`. The canonical preferences singleton owns stable user intent such as workout unit defaults and desired wearable providers. The hosted mailbox owner serializes one immutable per-member causal sequence across conversation and system lanes at append; each Web-approved sparse preference delta enters local pending state with its own event sequence, while the bounded canonical companion `bank/assistant-preference-mutations.json` retains only each field's last-applied event sequence. The preference value document stays strict and contains no runtime mutation metadata. An older or equal approved event terminally no-ops only its stale fields while non-stale siblings apply, so post-commit replay needs no event receipt, reservation lifecycle, or capacity policy. Distinct conversational commands from one accepted turn receive distinct event sequences and apply in command order. Tokenless legacy pending work is sequence zero: it drains, but cannot overwrite a field already touched by any legacy conversational or sequenced mutation. The canonical runtime projection never reorders emitted deltas by Web timestamps; the Web owner approves sparse deltas before mailbox delivery. The canonical assistant-input selector admits a bounded, cursor-ordered compound batch from one direct conversation and one provider-native reply anchor, or from one authenticated non-direct provider room across actor and reply-anchor changes, only when each positive mailbox causal sequence is the exact successor of the previous one. Every admitted group message remains a separate prompt entry with its own provider sender label, opaque accepted-message ref, text/attachments, and native reply context; if any Linq input has an explicit reply anchor, only exact per-message anchors are used and the unanchored latest-reply fallback is disabled for that compound turn. Foreground starts at the oldest fresh input in the current wake and never pulls older pending backlog ahead of it; background starts at the oldest replyable pending input. Any boundary change, sequence gap, legacy sequence-zero input, or 50-input bound ends the batch and leaves the remainder pending. For web-owned tone/voice updates and local `murph.assistant_style` commands, the runtime forwards the terminal provider-accepted input id from that validated batch; web resolves its live member-owned conversation row and derives the causal sequence. Exact-successor proof prevents the terminal input from crossing an intervening Settings mutation. Actual wearable OAuth/account/runtime state remains device-sync-owned operational state. Session persistence stores one canonical Codex App Server assistant target plus separate resume-state metadata rather than duplicating provider config across multiple runtime records, and turn execution resolves boundary defaults, persisted session target, and per-turn overrides through one explicit execution-plan seam before Codex request shaping. Provider-native resume state is the continuity authority when present: onboarding/bootstrap overlays must not clear a valid provider resume handle, and Codex receives current developer instructions through native turn context with a sanitized hosted catalog; other launches retain thread-level instructions and bootstrap when they change. Bootstrap transcript replay remains limited to fresh threads. Dates and dynamic workspace context remain current-turn user context. Active same-conversation input otherwise follows one lifecycle: the initial hosted mailbox compound batch is frozen against broad rediscovery before Codex starts, but an exact staged input notification may join the live Codex turn when it is the next positive causal-sequence successor and preserves the direct-conversation actor/reply-anchor boundary or, for an authenticated non-direct group room, the room, delivery route, account/audience, projection readiness, and reaction boundary. A projection-pending input is a causal barrier until the existing projection-completion notification retries it; terminal projection failure remains replyable through the normal fallback. Duplicate staging and projection-completion notifications at or behind the newest queued or committed frontier are ignored before successor proof. After the provider acknowledges `turn/steer`, Murph journals and checkpoints the accepted live input before any hosted tool effect or final delivery may proceed; any missing input, gap, boundary change, or missed live window remains pending for a normal later turn. Final-delivery and default hosted-tool effect keys use the newest accepted causal input as their stable anchor while answered-mailbox evidence retains the full set; preference mutations instead bind to the accepted message that requested each change; recipient identity is room-scoped for non-direct group delivery and remains actor-scoped for direct conversations. Participant-specific group effects use the existing accepted-message resolver at effect time, derive only provider-authenticated sender evidence from the exact opaque message ref, and leave canonical member resolution plus current membership checks to Web without accepting or persisting a model-supplied member id. Input with a strict active-turn target fails closed when that target is no longer live. For ordinary interactive Linq/iMessage and Telegram group auto-replies only, provider request 0 remains an in-memory draft through a four-second admission window; one same-thread provider request 1 may keep, replace, or suppress it, and only the selected result crosses `commit-started` into transcript and outbox state. Request 1 is the hard cap, while completed tools and progress effects remain authoritative. Murph may replay recent raw transcript turns plus bounded sanitized tool/provider audit entries during bootstrap or fallback continuity, and rely on provider-native resume or compaction for continuity, but that runtime context still must never be treated as canonical health memory or vault truth.
- Assistant user transcripts stamp the original inbound receipt on every new entry and expire text only from that stamp. Legacy entries without the stamp are a bounded rollout exception: phase one preserves them because settled-snapshot cleanup may already have deleted every trustworthy receipt join, and phase two may retire them only after 30 complete days of verified stamping-capable runner convergence. Transcript projection time and compacted runtime residue never become receipt authority.
- Assistant-generated one-time delivery staging has one flat runtime-owned ref shape: `.runtime/operations/assistant/generated-deliveries/<filename>`. The assistant may create and adopt a direct single-link regular file there only when the same turn establishes the delivery obligation and calls `send_vault_file` with a semantic provider call id; generated-file calls run on the existing serialized dynamic-tool chain, and missing call identity fails before adoption. Runtime parents are tightened to `0700`, the file to `0600`, and the friendly source is transferred to its deterministic owned ref with atomic no-clobber link/unlink plus exact interrupted-link recovery. This non-canonical private residue is included in encrypted hosted checkpoints while an exact filename/type/size/SHA-256 descriptor is active and is omitted from portable support bundles with the rest of `.runtime/**`. Snapshot construction first removes runtime-owned operator-home symlinks before state-aware quiescent cleanup. The generated-delivery pass runs independently before unrelated pending-input compaction and broad residue maintenance, validates the complete direct-file inventory and outbox state, and removes only terminal, changed, or orphaned owned files; later archive planning cannot reintroduce removed residue. An orphan hardlink removes only its runtime link. Legacy nested directories are retained as opaque, counted residue without vetoing independently trusted direct-file cleanup; an active hardlink, unsafe direct name, symlink, special root entry, or untrusted live inventory still fails closed. `exports/assistant-deliveries/**` remains ordinary vault data and receives no ownership, deletion, or packaging-exclusion semantics. The reader-compatible phase-one release is the rollback floor while any persisted outbox or checkpoint can contain the runtime ref.
- An authenticated member's private full-workspace archive includes every workspace file as-is, including hidden runtime records, history, configuration and credential-bearing records. Hosted-checkpoint and support-bundle filters do not define this user-requested scope. The assistant preserves original bytes and paths, stages only the new archive, and uses the existing file-and-destination approval. This does not widen hidden attachment refs or grant host/other-workspace access.
- The private `materialize_vault_media` tool shares `send_vault_file` admission and is deferred through native tool discovery. It accepts up to 100 exact vault-relative paths or `all: true`, enumerates the existing hosted catalogue including cold ingest months, and admits a catalogue-ordered prefix whose cumulative bytes fit the 100 MiB secure-file cap, reporting every remaining path as unavailable for size. The admitted paths pass once to the shared sequential materializer. Cold-ingest installs recheck the exact catalogue identity under the canonical write lock so a concurrent backfill survives. Canonical retirement and expiry take precedence over the per-file size cap; cleaned-up privacy tombstones remain obsolete, and expired paths with surviving unverified bytes remain disclosed as unavailable. Its counts and unavailable paths/reasons come only from authoritative per-path outcomes; it never returns bytes or reaches operator-home. Complete workspace ZIPs hydrate first, preserve local files as-is, and disclose unavailable or unverified files. A finished ZIP over 100 MiB fails secure-file preparation; files are never dropped to fit.
- Secure vault-file delivery uses the same approval and outbox owners for iMessage and private Telegram conversations. Preparation and approved dispatch compose the hosted materializer into the shared ordinary-vault reader with the secure-file size cap. Dispatch retains the approved filename, type, size, hash and destination, and refuses unavailable or changed media without provider delivery; generated-delivery ownership and Telegram sending-claim ordering are unchanged. The shared extension map accepts common images, audio, video, documents, and ZIP/GZip archives with provider-supported MIME types; unknown extensions remain unsupported. Unsupported-format tool results offer conversion or a new ZIP without exposing private exception text. File size, exact-byte hash, destination approval, and staging ownership rules apply to every format. Telegram delivers these as files through `sendDocument`, not native photo, voice, or video messages. An older runner cannot revalidate newly accepted extensions (and its cleanup can treat their staged bytes as invalid), so expanded readers are the rollback floor once new-format intents exist; deploy the reader-only prerequisite and prove convergence before removing its temporary writer gate, following [the reader-first release order](apps/cloudflare/DEPLOY.md#common-media-secure-file-reader-floor). Telegram exposes `send_vault_file` only with a confirmed direct audience, concrete current destination, and hosted approval port. Telegram direct-file preparation hydrates remote media through the invocation materializer immediately before reserving its non-idempotent sending claim, so interruption or owner loss leaves that intent claimable. Unavailable media preserves its retryable or terminal classification. Dispatch then publishes the claim through the existing durable-checkpoint barrier, including ordinary retries. After that checkpoint, dispatch consumes the exact file-and-destination approval; a recognized transient consume failure retries the same approval generation and consumer, while refusal, expiry, identity mismatch and changed bytes stay terminal. Dispatch reloads verified bytes and sends one multipart `sendDocument` through the Worker-owned Telegram egress boundary. Cold recovery of that claim retains an uncertain terminal outcome instead of replaying a possibly accepted upload. Document delivery shares binary upload and definitive-rejection retry handling with voice; it never follows chat migration away from the approved destination or automatically retries an ambiguous upload. Deploy the Worker allowlist before enabling the new runner capability, and retain compatible runners once Telegram file intents exist.
- Hosted `murph.assistant_style` resolves the selected turn's Humor, Push,
  Detail, and conversational-only Unhinged sequence at mutation time through the signed Web personalization port.
  Web binds the terminal provider-accepted input id from the validated compound
  batch to the callback member and its live mailbox row; persisted assistant-input
  files are never numeric authority. Missing or ambiguous authority fails the
  hosted write closed without blocking the ordinary reply.
- Storage-policy hard line: if a datum is user-facing, queryable, or something future product features will build on, it belongs in canonical vault records or explicit derived materializations, not in assistant runtime. `vault/.runtime/operations/assistant/**` is for execution residue, replay/continuity artifacts, and operator diagnostics only.
- The hosted gateway plane is a derived operational model over inbox captures, assistant bindings, sent outbox deliveries, and approval state. Hosted Durable Objects may materialize hot gateway projections and short-retained event logs for transport-facing reads, but those projections are never canonical health truth and must remain rebuildable from canonical vault evidence plus non-canonical runtime state. There is no local gateway projection/control surface.
- Hosted concurrency belongs to one fenced workspace, not to an assistant turn. The runtime starts independent device, clinical-record, and deterministic environment attempts through existing mailbox claims, with at most one sending attempt per family. Conversation admission and reply delivery do not join or cancel those attempts. Conversation admission may defer or abort device-import preparation before publication; it never cancels downloads or attempts. The same owner survives model-free startup and a foreground upgrade; assistant-execution policy still controls which families may run. A shared publication owner serializes metadata compare-and-swap calls and retains the newest accepted version plus staged status. Only a canonical receipt append, receipt recovery reset, or accepted quiescent snapshot may replace receipt state. Canonical file commits and projection rebuilds retain core's existing cross-process lock; provider downloads and model execution stay outside it. Full snapshots close admission and join owned work, then derive wake and receipt metadata from the settled state. Fresh input can withdraw an ordinary snapshot wait without waiting for a slow child to exit; actual workspace release still joins that child. Completion effects become eligible only after the snapshot that captured them. Existing recording rows, connection epochs, exact dirty revisions, handled prefixes, and retry fences remain authoritative; unrelated mailbox rows may complete out of order. Voice work that enters the shared writable model retains foreground model ordering.
- Hosted execution state for `apps/cloudflare` stores encrypted hosted workspace checkpoint refs plus legacy encrypted artifact objects, runner-secret blobs, and per-user coordination metadata. The live v2 snapshot ref is a direct R2 presigned PUT, single-object encrypted `tar.zst`; the Worker only handles JSON start/complete metadata and never receives the snapshot body. Live restore and checkpoint construction accept only v2 refs or null bootstrap state; pre-v2 full/base, layered `{base, hot}`, and working `{base, delta}` refs fail before mutation. Legacy ref decoding and object cleanup remain for orphan and retained storage metadata. Production v2 snapshot construction does not create legacy artifact sidecars. The v2 direct-R2 workspace snapshot includes canonical `vault/**`, durable operational runtime continuity under `vault/.runtime/operations/**` except explicit unsafe/process-local exclusions, the hosted operator-home directory marker, and only the Codex rollout JSONL files under `.codex-hosted/sessions/YYYY/MM/DD/` that are explicitly referenced by live assistant session resume state with no separate continuity manifest. They do not persist the operator config file; hosted assistant defaults are recreated from trusted platform runtime env after restore so executable assistant selectors cannot be carried forward by workspace snapshots. Hosted Codex config disables Codex-native memory generation and use for every session; any previously generated artifacts are inert, are not product truth, and remain outside the broad checkpoint surface unless an explicit allowlist/inventory is added. Foreground assistant turns do not publish a separate Codex continuity artifact or snapshot pointer; provider-native continuity is durable only through the normal idle workspace snapshot path. Live correctness barriers, including `system_mailbox_receipt`, `assistant_runtime_commit`, `provider_cleanup`, outbox, mailbox import, and active-turn checkpoints, stage local runtime state and terminal evidence without publishing hosted workspace snapshots. `canonical_runtime_commit` uploads exact hosted canonical write receipts to supervisor-owned artifacts and publishes a bounded receipt-log ref through a status-only workspace checkpoint that retains the prior snapshot ref. Restore replays those receipts over the prior snapshot and marks affected context domains dirty; the next idle snapshot becomes authoritative and omits the receipt-log status. `packages/core` `WriteBatch` is the canonical mutation contract for vault writes and emits the exact hosted canonical write receipts. `idle_shutdown` is the only live hosted workspace snapshot producer; its abortable maintenance compacts eligible integration-ingest shards into verified Brotli under the vault layout contract without adding a new file family, then the v2 snapshot path checks the runtime write fence before direct R2 upload so stale invocations abort before upload. Excluded local runtime state includes assistant JSONL event logs, device-sync control/token stores, parser executable-selector config, rebuildable local projections under `vault/.runtime/projections/**`, ephemeral cache/tmp state, secrets, quarantine/repair payloads, locks, pid/socket files, operator config, arbitrary Codex auth/credential/cache/tmp/log/history/key/cert/socket/lock files, Codex prompt-history files, Codex SQLite metadata, unreferenced Codex sessions, archived Codex sessions, and local incur CLI defaults. Hosted snapshots keep assistant diagnostics snapshots, status snapshots, runtime budgets, and pending anonymized issue records for continuity while leaving append-only event logs local; routine diagnostic info events are not mirrored into runtime events, and warning/error diagnostics stay in the small recent diagnostics snapshot tail. Hosted Codex continuity diagnostics are derived from assistant session resume state and may expose only counts, byte totals, and keyed hashed rollout-relative names when the hosted log fingerprint secret is configured; they must not expose raw Codex home paths, filenames, prompts, or credentials. Restore sanitizes native Codex resume metadata when the referenced rollout file is absent, does not match the saved Codex thread id, or is not a regular file under `.codex-hosted`, then prunes restored `.codex-hosted` contents back to surviving session-referenced rollout files. Large raw files under `vault/raw/**` are inside the encrypted v2 tar.zst instead of separate artifact refs. Browser-vault snapshots are a separate encrypted hosted sidecar for dashboard use only and now contain a typed dashboard projection bundle rather than a hosted clone of canonical vault entities or a generic read-model payload; workspace checkpoints do not write browser-vault replica refs. Web-owned Postgres stores signed wrapped hosted domain-root envelopes in `hosted_user_crypto_envelope` plus append-only `hosted_user_crypto_audit` rows; plaintext root keys are never stored, web wraps use GCP KMS AAD, authority signatures are verified before use, and the signed worker crypto-context callback returns only ingress/runtime envelopes for Cloudflare's P-256 recipient unwrap. The worker-facing HTTP surface is intentionally narrow: signed Temporal `POST /internal/users/:userId/runtime/ensure-processing`, signed memberless `GET /internal/temporal-worker/binding-admission`, Vercel OIDC-authenticated browser-vault session, user-data deletion, status, and web-owned Telegram usage-limit notice routes, plus the signed deploy-smoke callback and public `GET /` / `GET /health`. The memberless Web owner is `GET /api/internal/hosted-orchestration/temporal-worker/binding-admission`; both owner responses are uncached, contain only the shared `bindings-v1` production owner/key identity, and exist only to admit exact-key Temporal worker startup before poller registration. The per-user Durable Object keeps only execution coordination and other opaque runtime metadata in SQLite rather than a canonical queue-history model; the web-owned hosted workspace pointer is the latest checkpoint fence and any Cloudflare bundle cache stays process-memory only. There is no staged dispatch-payload control plane or CRUD seam anymore. Execution-time web callbacks are narrow and signed: the runtime may fetch mailbox rows, fetch signed ingress/runtime crypto context, read/checkpoint hosted workspace state, write redacted runtime logs/status, start a device connect-link, fetch/apply/ack hosted device-sync runtime authority including dirty-pending and dirty-ack state, record bounded hosted product feedback, record hosted Codex auth state, or record hosted usage directly into web-owned Postgres. Temporal owns accepted message-webhook, Cloudflare Email ingress, due-reconcile device-sync scheduled wakes, billing/manual, and browser-vault execution wake orchestration by pointer-only signal after the owning web mutation commits; Vercel Workflow supplies execution time for one Stripe receipt attempt after local signature verification and receipt recording. The receipt owns retries and activation acknowledgement; the bounded minute cron dispatches due receipt IDs through the same transport. Workflow is not the hosted runtime wake scheduler. Device-sync webhook freshness is dirty-state owned: web persists trace/audit plus per-connection dirty state, appends one bounded `device-sync.wake` mailbox handoff on clean-to-dirty transitions, and completes trace acceptance in the same transaction. The runner pulls and acks dirty rows through signed callbacks. Temporal owns the global device-sync due-reconcile cadence by starting a short-lived reconciler workflow that calls a signed web scheduled wake sweep; that web command reads canonical due-reconcile facts, records due-reconcile wake markers, appends bounded `device-sync.wake` mailbox handoffs, and returns count-only summaries to Temporal. Dirty/stuck rows may be included only when they are due-reconcile candidates; dirty state remains the durable work source, not a separate scheduler queue. The existing mailbox-handoff sweep re-signals one exact unconsumed `device-sync.wake` pointer per user alongside its other durable mailbox candidates after a failed first signal. It reads mailbox and lane-watermark truth, not dirty rows. Temporal signal failures after post-commit clean-to-dirty webhook handoff are logged instead of failing provider ingress; there is no Vercel mailbox-lag cron, dirty-sweeper backstop, or DB-backed pending-handoff table. Missing managed crypto now fails closed outside the explicit activation-time provisioning path, and ciphertext envelopes still decrypt by envelope `keyId` through the configured keyring.
- Closed UTC months of `ledger/integration-ingests/YYYY/YYYY-MM.jsonl.br` reuse
  `hosted-media-refs.json` and the encrypted member-scoped media store with the
  non-expiring `integration-ingest` kind. The producer externalizes unambiguous
  Brotli shards only when their month is older than the UTC month of now minus
  10 days, exceeding the routine 7-day lookback. The current month and newly closed
  months within that delay stay inline. Existing cold references remain cold;
  after a verified thaw, an amended month waits for the same cutoff before
  re-externalizing with its new hash. Provider imports retain their source-derived historical ingest month.
  An explicitly referenced cold month is immutable in the reader release; attempts
  fail with retryable `HOSTED_COLD_HISTORY_UNAVAILABLE`. Device jobs remain queued
  beyond their attempt ceiling and never acknowledge unpublished payload IDs.
  Sparse checkpoints retain
  cold references even when no local bytes exist, including after a lazy read.
  Core history readers verify size and SHA-256 before enumeration, using an
  invocation-scoped artifact materializer shared by system-mailbox, background,
  and assistant work after restore; independently prepared receipt replay owns
  its restore scope. Neither scope survives its invocation. Otherwise missing or
  invalid bytes return retryable `HOSTED_COLD_HISTORY_UNAVAILABLE`. Repairs and
  migrations cannot interpret that failure as empty history. Full v2 archive/export
  planning requires verified local cold bytes unless the checkpoint publisher
  explicitly excludes their published references. Integration ingests remain
  outside `VAULT_QUERY_SOURCE`; neither query manifests nor query section files change.
  Old inline snapshots remain readable. Account deletion sweeps the existing media
  prefix and upload drains. Settings export remains the dashboard JSON projection;
  it has never exported raw ingest payloads. Deploy the database expansion, Web
  acceptance and Worker/runner reader-preserver release completely before deploying
  the separate producer commit. No runtime flag controls this split. Before any
  producer runs, the reader release may roll back to the prior inline-only release.
  After the first sparse checkpoint, the retry-aware reader/preserver release is
  the rollback floor. It preserves references and verified reads, and keeps cold
  historical appends queued until a thaw-capable producer release returns. Earlier
  reader-only revisions that reject these appends non-retryably are not safe floors.
  Earlier runners silently discard the new kind when parsing and rewrite the
  catalogue without it at checkpoint, losing workspace history and orphaning its
  objects. Never route sparse workspaces to those binaries.
  The 10-day delay adds no rollback floor or coordinated rollout requirement:
  compatible older producers simply externalize sooner using the same formats.
- Hosted conversation startup performs no integration-ingest archive recovery sweep. Canonical source resolution repairs only an encountered duplicate closed shard, re-enumerating it under the existing write lock and retaining full content validation. The idle archive owner still handles global maintenance; unrelated historical conflicts do not block a plain conversation. Initial target selection and the first mailbox import reuse the configuration already resolved by the operator-config owner. Later wake imports read current configuration through their existing path. Web sidecar payload reads similarly receive the immutable item already read by admission, while the payload query retains its live retention relation predicate.
- Closed event-ledger and audit archiving precede the integration-ingest archive action in that same `idle_shutdown` maintenance step. All three share the existing total 30-second archive budget: a foreground wake aborts the work, while valid closed event and audit months are streamed into verified Brotli archives before the snapshot. Event and audit storage share the core-owned directory-bound JSONL archive implementation, including content-receipt append, rollback and exact duplicate repair. Audit queries and document provenance retain logical paths; independent audit receipt replay retains identity-based reconciliation. Archive-aware readers and writers ship together, and older plain-only audit readers are not a supported rollback after archival. Remaining plain months are the durable continuation, so this adds no queue, cursor, or second maintenance owner.
- Native Codex Responses requests opt into twelve-hour prompt-cache retention
  only for session conversation reply turns. The per-turn label applies to their
  tool continuations, silence closing calls, and same-thread reconsideration.
  Scheduled, notification, operator, recap, and compaction requests retain the
  provider's thirty-minute default. Native usage preserves twelve-hour writes as
  a subset of aggregate writes; TypeScript and Web price that subset once at the
  longer rate. Rollout ordering lives in `apps/cloudflare/DEPLOY.md`.
- OpenAI Responses HTTP bodies enforce the same subscription-access decision as Images API egress when a native image tool is requested. A Responses WebSocket handshake cannot inspect later frames, so it is admitted only when that access is allowed; otherwise the Worker answers 426 and native Codex uses HTTPS for the session. The Worker passes admitted upgrades through unaccepted and never relays frames. See [Starter image access](agent-docs/product-specs/starter-usage.md#text-entry-and-image-access).
- Foreground assistant automation-directory receipts include an immediate assistant wake in the same status-only `canonical_runtime_commit` that publishes the receipt-log ref and retains the prior snapshot ref. The committed workspace wake is durable product truth. Web checkpoints send no Temporal signal; a successful final ownership release emits an attempt-ended hint after the response, without an actionability pre-read. Temporal invalidates its wait for every ended attempt and clears accepted ownership only for a matching identity.
- Browser-vault replica refresh is normal hosted runtime work, not a detached container side path. Web owns browser-session freshness backstops for missing, unreadable, age-expired, generation-mismatched, or client-known-outdated replica refs and represents refreshes as low-priority system-mailbox runtime work after the browser response; source-hash freshness belongs to the assistant runtime because it can restore and hash canonical query sources. The shared browser-replica contract owns one current projection generation carried by both the encrypted payload and its published ref. Missing or mismatched generations remain readable for deploy compatibility but are always stale; any projection-shape or interpretation change that makes old sidecars incomplete must bump the shared generation instead of adding route-specific checks. Generation 10 atomically names one legacy compatibility monolith, fixed encrypted `core`, `labs`, and `metrics-index` children, and 32 deterministic encrypted metric buckets under that one ref and data-key envelope. Core carries canonical experiment entities but no derived experiment cards or saved outcomes; the metrics index retains saved outcomes for complete private export. The retired card array remains empty in the core wire payload for older Web readers. Each child independently chooses bounded gzip or identity encoding before encryption; shared replica readers request only their required fixed children and metric buckets, and distinguish unloaded series from genuinely empty series. Complete export is the only all-bucket consumer and processes buckets sequentially. Cloudflare stays a thin runner: it selects authenticated ciphertext objects but never decrypts health data or owns route interpretation. The assistant runtime builds the replica from one strict canonical snapshot under the restored `vaultRoot`, derives metrics in memory without touching the local SQLite projection, uses a stable canonical query-source hash that excludes mtimes and runtime paths, checks the hash again before publish, and may publish an empty current replica when query-visible content was deleted. Replica writes must use the runtime browser-vault store under the active write fence, and the old container `/internal/browser-vault-refresh` path is removed; deploy-skew callers receive an explicit removed response instead of executing a half-removed write path. Before publication, the per-user runner records one top-level planned ref as the durable delayed-cleanup obligation, admits the complete bounded-concurrency object set under the active write fence, and waits for every object write to settle. Account deletion stops the runner and drains or expires that exact admitted publication before its final prefix sweep. The orphan-cleanup alarm waits 65 minutes, re-reads the Web-owned current workspace ref, and deletes the non-current top-level object plus its deterministic children while retaining failed deletions for retry; current replicas therefore cannot use a blanket age-based R2 lifecycle rule. Browser-vault replica writes remain capped at 50 MiB. Wake or host preemption retains the current mailbox item only after every started local child settles; timeout, source change, publication conflict, generic failure, and oversized output terminally advance it so unchanged maintenance cannot block shared runtime control. A later browser freshness request can enqueue fresh work. These outcomes do not block foreground assistant work, outbox delivery, runtime-owned idle checkpoints, or runner alarms. Web and Worker/runner skew stays fail-soft by serving readable stale replicas during the documented reader-first rollout, while the first bucketed publication establishes the bucket-aware Worker/runner as a hard rollback floor.
- The authenticated Web product retains Home for onboarding, messaging and usage recovery, plus Settings and supporting account flows. Training and older health dashboard routes redirect to Settings. Connection callbacks render their confirmation in Settings; previously issued Home return URLs still render the same confirmation on Home. The global Browser Vault React provider, in-memory warm store, polling, metric-demand hooks, development personas and public-homepage preparation are removed. Home reads only published `core` lab presence through existing member/consent authority and the authenticated decoder, with a two-second end-to-end deadline: at most one replica-pointer read, one control session request and one decode. Missing replica means the existing empty onboarding state; malformed, unreadable or timed-out data stays unknown and cannot invite upload. This advisory read adds no refresh wake and at most two seconds to the existing parallel Home projections. Shared replica publication, authenticated session endpoint, loader, native profile adoption and explicit Settings export remain. Auth cross-tab session invalidation remains owned by the auth provider even though its module retains the browser-vault name.
- Any inbox-to-canonical promotion idempotency must be stored in or derivable from canonical vault evidence, not `.runtime/` alone.
- General assistant/session state belongs under `vault/.runtime/operations/assistant/**`, including local transcript files, per-turn decision receipts, replay-safe outbound intent journals, pending anonymized assistant-runtime issue records, bounded local diagnostics/runtime event logs, diagnostics snapshot counters and recent warnings, persisted assistant status snapshots, and runtime automation execution state plus run history. Hosted assistant provider usage, including the requested and served model reported by Codex App Server, is recorded directly through the hosted runtime platform into the web-owned usage ledger instead of becoming assistant runtime state. Durable user-facing memory belongs canonically in `bank/memory.md`, typed preferences such as workout unit defaults and desired wearable providers belong canonically in `bank/preferences.json`, and durable scheduled prompt configuration belongs canonically in `bank/automations/*.md`; capture-scoped rebuildable audit artifacts stay under `derived/inbox/**`, while durable compiled knowledge dossiers live under `derived/knowledge/**`.
- Corrections intended to change future behavior update the existing canonical owner consumed by that behavior before confirmation. Shared assistant guidance distinguishes one-off revisions, task-scoped changes, and broader preferences; conversation history or a note in another surface cannot substitute for that owner. It preserves unrelated state and saves reusable intent without copying incidental example facts. Existing consent, audience, tool availability, and failure rules remain authoritative.
- Assistant tone, voice, and personality values remain canonical in the active runtime's `bank/preferences.json`: a person vault configures that private Murph, while a synthetic thread-container vault configures the room Murph. Nullable `HostedMember` assistant-style columns are the authenticated web mutation projection; only person-member rows feed personal Settings. Web emits strict sparse `member.preferences.updated` deltas, and the hosted system mailbox applies every delta in mailbox order; preference events are never latest-wins snapshots, and an older retry blocks newer deltas so sibling settings cannot be lost. The scheduled preference-handoff backstop selects active people and active synthetic rooms through the same owner-or-current-participant access derivation before its bounded limit, then rechecks canonical runtime access before signaling.
- Hosted core assistant inference uses OpenAI. Web owns model and reasoning
  preferences; Settings and the input-bound assistant-configuration tool share
  that owner. Cloudflare keeps the real OpenAI credential and gives the runner
  a signed provider/user/runner credential for the existing Responses intercept.
  Web records model usage and its immutable pricing snapshot. Specialized tools
  retain their existing provider owners. When reading a saved conversation from
  a retired inference target, the existing session parser preserves conversation
  identity and history while clearing its incompatible native resume, model, and
  profile. New configuration and writes accept only OpenAI targets.
- Assistant input follows one spine for local and hosted execution: source adapter -> `AssistantInputEvent` -> `AssistantInputSource` -> scanner/active turn -> accepted-input journal -> Codex. Source adapters may project accepted input into inbox for search, attachments, UI, and diagnostics, but inbox projection success is not the gate that decides whether Codex can see a decoded conversation message. `AssistantInputEvent` may carry bounded prompt-readiness facts such as attachment descriptors and minimized channel source metadata; prompt construction must read those first and use inbox capture/envelope data only as projection enrichment.
- Cross-session auto-reply context consumption is portable private assistant operational state under `vault/.runtime/operations/assistant/auto-reply/**`, not an outbox mutation or a second delivery owner. One schema-versioned atomic record per exact route stores only `settledThrough` delivery order (`sentAt`, then `intentId`) and at most one pending `{ acceptedThrough, order, turnId }` claim. `acceptedThrough` preserves the one earlier same-turn claim whose receipt evidence exists when a newer steer is attempted; it is not committed until that turn becomes terminal. Linq partitions by the exact normalized provider thread target; stable email partitions by concrete identity, actor, and stable thread while excluding rotating serialized targets; every other route requires concrete channel, actor, thread, and exact delivery target. Legacy wildcard matches that cannot resolve to one digest are ineligible for optional unanchored context, while an exact provider-message-id anchor remains authoritative. The provider boundary writes or verifies the claim only after the consuming running receipt and accepted-input journal exist and before provider egress; exact anchors persist that bounded claim even while legacy migration is incomplete, while optional unanchored context waits for the marker. That same generic receipt is the sole terminal commit witness: completed or deferred folds the matching current order or its previously accepted fallback monotonically into `settledThrough`, failed or blocked discards both, and running, missing, or corrupt blocks optional context during foreground work. Route maintenance never runs before provider start or response delivery. Local and one-shot owners reconcile only after the current pass's direct delivery or queue drain completes and before the next pass or one-shot return; hosted foreground work performs no full-history maintenance; hosted background passes reconcile after their delivery boundary. Unmigrated workspaces wait for background or idle maintenance before optional unanchored context becomes eligible; exact provider-message anchors remain available. A maintenance-only hosted mutation promotes that pass to a durable checkpoint, while idle snapshot residue remains the fallback owner. The one-time migration reads trusted outbox and receipt inventories cooperatively under the runtime lock. Fresh foreground discovery raises the yield signal before lock-bound input staging and re-arms it after durable staging, so traversal can release the lock between entries; process or lease aborts also stop per-entry work. Migration folds every legacy terminal consumption and running consumer into the greatest per-route suppression watermark and writes the marker last; a partial fold reports its mutation for checkpointing and remains safe to repeat. Later maintenance reads outbox authority plus only the exact receipt named by each pending route. At that quiescent boundary an unresolved pending claim is retired into the same suppression watermark without asserting successful provider consumption, while an exact provider-message anchor may still bypass the watermark. A route record is removed immediately when no remaining outbox delivery can select that route, even if it contains an obsolete pending claim, so file cardinality follows live authority rather than historical routes. Folding on a bounded foreground read or post-delivery reconciliation is compaction rather than a post-finalization correctness write. Outbox state remains the content and delivery-attestation authority. Approved vault-file attachments remain bounded historical delivery facts even after the route watermark consumes them, including same-session sends completed outside the model thread; consumed file facts carry no automation references or occurrence annotations and never reclaim the delivery. In private direct replies, the bounded route-matched delivery reader can retain the latest consumed singleton workout relationship for interpretation; it strips consumed text and automation occurrence annotations, does not reclaim the delivery, and honors newer context decisions. The workout tracking product spec owns that continuity contract.

- Provider transcript history and channel-native delivery history should stay with upstream adapters when possible; Murph stores local assistant transcript copies, minimal manual aliases, explicit conversation bindings, fixed auto-reply channel enablement state, timestamps/turn counts, provider session references, runtime automation run history, compact system-emitted turn receipts, idempotent outbound intent state, diagnostics counters/warnings, and persisted status snapshots under `vault/.runtime/operations/assistant/**`. Assistant runtime directories must stay private (`0700`) and assistant runtime files must stay private (`0600`). Secret-bearing provider headers for persisted sessions live only in private sidecars under `vault/.runtime/operations/assistant/secrets/**`; the general session JSON keeps only public headers, diagnostics/runtime-event writes redact inline secret material before persistence. Inline secret findings indicate stale local session data rather than a supported migration path. Fresh sessions may inject a small canonical memory block from `bank/memory.md`, and assistant turns now use one shared CLI-first Murph runtime surface plus a small helper-tool layer across manual and message-triggered automation turns. Codex App Server is the hard-cut assistant adapter: it reaches the canonical `vault-cli` surface through native local CLI/filesystem/env authority, defaults to unsandboxed execution plus no approval friction, and is trusted as a local operator path. Assistant-engine keeps one Codex App Server process warm across ordinary turns while the same restored workspace remains active; each ordinary turn is an RPC into that process. Prompts, session/thread/turn ids, working directories, thread capability configuration, delivery routes, and invocation-scoped automation or device authority stay in request data rather than process launch identity; thread capability configuration is supplied on both start and resume. Those capabilities are exposed only through narrow typed tools on the current root turn and are absent from the App Server and descendant shell environments. Before any hosted restore validates, replaces, clears, or sanitizes Codex home, the Cloudflare container invocation boundary synchronously stops the engine-owned process; the next process rebuilds its private indexes from the retained rollout. Other process replacement is limited to owner shutdown, process exit, proven unhealthy or poisoned protocol state, explicit operator shutdown, explicit workspace invocation abort/preemption, or a genuine process-level configuration change that Codex cannot accept through RPC. An explicit abort synchronously stops the exact owned App Server before the container job slot can be reused; ordinary turn and invocation completion do not. Codex App Server owns provider-native web-search behavior; Murph normalizes Codex `web.search` events into assistant trace and status output without carrying a separate Murph-side search provider or web-read tool layer. Managed OpenAI standalone search crosses the existing Worker credential boundary only as exact `POST /v1/alpha/search`; the Worker revalidates the provider/user/runner identity, injects the Worker-owned OpenAI credential, and strips runner authority before forwarding it. Accepted inbound channel messages are therefore treated as operator-authorized actions for the bound vault and may use the assistant runtime, canonical `memory`, canonical `automation`, self-target, and vault query/write surface. Murph owns transcript policy, turn orchestration, and tool/runtime planning, while canonical vault records remain authoritative on conflicts.
The Codex dynamic-tool registration boundary derives one compact, complete JSON
Schema supplement from each admitted tool's canonical `inputSchema` and appends
it to the top-level description. The original schema, tool identity, namespace,
loading policy and dispatch authority are unchanged. The document is not
flattened, truncated or translated into another constraint language: descriptions,
required fields, conditional branches, defaults and reference scope survive even
when native schema normalization or code-only type rendering is lossy. This is
model-visible contract preservation, not grammar enforcement; existing runtime
validators and effect owners remain authoritative. Deferred tools retain deferred
exposure. Full documents cost bytes when registered and when actually exposed;
the testing owner records complete first-request measurements rather than an
assumed token or zero-cost claim.
Named nutrition-card metrics retain their complete object schemas instead of
factoring their types into sibling pattern constraints. Personalization keeps
its update properties together, using a minimum property count and paired-field
dependencies for sparse edits. Required-only alternatives must not replace the
field-bearing object in Codex's generated declaration.

`buildAssistantCodexContractFingerprint` hashes supplemented dynamic-tool
declarations and the existing route compatibility identity. With the sanitized
hosted catalog it excludes mutable instructions: the module-owned base kernel
refreshes on cold `thread/resume`, and current developer instructions use
`turn/start.collaborationMode` on warm and cold threads. The hosted catalog removes
baked collaboration-mode instructions because pinned Codex otherwise gives them
priority over the supplied instructions. Catalog and adapter ship together in the
runner. Without that catalog, or with a different explicit catalog override, the
adapter retains thread-level developer instructions. The ordinary local planner
hashes instructions too, so changed guidance starts a fresh thread with bounded
history instead of silently retaining stale guidance. One shared capability check
selects both transport and fingerprint behavior; no generated catalog/cache or
additional process is needed. Codex retains
prior history, appends changed native context, and avoids repeating unchanged
instructions. Dates and dynamic workspace context remain outside the fingerprint.

Pinned Codex cannot replace dynamic tools on resume or turn start, so changed
tool descriptions, schemas or availability still bootstrap with bounded history.
Provider/sandbox and other existing route compatibility boundaries remain; a
model-only switch remains compatible. The existing legacy hash fallback checks
both prior route-hash forms and accepts an old full-instruction binding only when
its current instructions and tools still match, then persists the smaller identity. Older mismatching bindings may
bootstrap once; there is no new persisted version, migration owner or reset path.

Assistant-engine intentionally keeps one Codex App Server slot warm across
ordinary turns while one restored workspace remains active. Overlapping
turns fail busy instead of spawning parallel app-server processes. Owner
shutdown may stop an idle process; active turns must first use the turn
interrupt/abort path. The warm process is spawned from a stable temp directory,
never the workspace path. Hosted restore stops it before any Codex-home
replacement or sanitization; the stable cwd separately prevents the process
from anchoring itself to a workspace inode. Threads receive the current
workspace through the explicit per-thread `cwd` param.

Browser live voice is retired. There is no website call page, call-control or
voice-input admission route, native media attachment, invocation call retention,
or public Live provider forwarding. Historical voice mailbox and usage records
retain their existing readers; pending voice delivery fails terminally without
provider entry or a fallback to another channel. Messaging voice memos remain
supported. Codex uses the pinned 0.173.0 release with `patches/codex-websocket-ack.patch`
for a 15-second first-frame WebSocket acknowledgement bound. Later frames
retain the native stream idle timeout. The separate
`patches/codex-prompt-cache-retention.patch` opts conversation reply turns into
twelve-hour caching; other turns and compaction use provider defaults. Existing
accounting readers price the native twelve-hour write subset.

For established hosted conversation work, the first fresh auto-reply-enabled
pre-pass Linq or Telegram input candidate staged after restore and final Codex
config/auth preparation may begin process-only spawn and initialization while
the remaining mailbox work continues. Email, self-authored Linq, bootstrap,
system, maintenance, replay, and active-turn imports do not admit preparation;
the first staged pre-pass conversation decides for the invocation. Readiness is
memoized on the exact process and does not reserve a turn; a matching
foreground turn synchronously reserves that object before joining readiness.
Preparation sends no thread, turn, provider, account, tool, or compaction
request, and launches no detached child. Speculative preparation never evicts
a healthy claimable resident with another launch identity; only authoritative
foreground acquisition may replace it.
The preparation call returns a cancellation handle bound to that exact process,
so invocation release cannot cancel a later replacement. Checkpoint and
invocation-release boundaries first close and join asynchronous preparation
admission, then stop and settle pending unclaimed preparation while ready idle
processes stay warm.
Exact object identity binds cancellation to the admitted process. The existing
engine-owned warm-slot transition lock serializes inspect, exact teardown,
publication or reservation, and workspace-boundary admission. The same owner
marks the full boundary call active, so resident preparation declines and warm
foreground or account acquisition begun while it is active fails busy instead
of queueing a replacement behind that boundary. A caller that already obtained
a slot-transition ticket retains FIFO priority, so the boundary observes that
process or fails busy rather than overtaking it. Process initialization,
foreground readiness, and the potentially long background-work wait remain
outside the lock. No second owner, lock, queue, scheduler, keepalive, or longer
container lease is introduced.

Detached MultiAgent V2 work is a bounded path, not a process-memory queue.
Before the root reply, Murph retains a durable accepted input, canonical fact,
or raw source and gives each child its exact source words, ids, or refs. A
loaded skill may assign one independent canonical record family per child; all
writes remain idempotently attributable to that source. In ordinary private
turns, bounded multi-pass canonical CLI work may run in a fresh native child even
when its result is needed for the reply; tiny tasks stay in the root unless the
member requests delegation. The root uses native `wait_agent` and synthesizes the
result before its final reply. Children replace root work rather than duplicate
it. The default target for these substantial tasks is GPT-6.2 Sol medium when
native model overrides are authorized; an explicit member child-model choice
wins, and runtimes without overrides inherit their authorized model.
`fork_turns: "none"` excludes conversation history. The native
`subagent_developer_instructions` override separately replaces the full parent
Murph prompt and member snapshot with bounded leaf policy. Assignments carry only
relevant inputs, exact constraints, audience, read/write scope, canonical CLI
instructions, provenance, and stopping conditions. Native sandbox/provider
permissions and base instructions remain inherited. Dynamic/server tools,
browser, phone, external effects, sensitive judgments, and member delivery stay
parent-owned; unsupported child steps report a blocker rather than bypassing
that authority. Fresh children still pay their own prompt costs, so savings
require replacing substantial repeated context or large tool output. Failure yields an honest blocker,
not a promise of an automatic follow-up. Independent onboarding saves remain
nonblocking. A child terminal event is only an advisory lifecycle receipt, so canonical readback
confirms a write before Murph reports it as finished.

Hosted configuration admits one root plus at most three concurrent children
per session. Each child is a one-shot leaf with one bounded family: no
interaction with the root or another child, reuse, nested spawn, or background
terminal is allowed. Root completion and later ordinary turns leave valid
detached work alone. When a root replies while its child is still generating,
every later ordinary inbound root turn checks Codex's native parent-thread
completion context again. It incorporates a newly completed relevant result at
most once. It uses native `wait_agent` if the current request needs that
unfinished result; otherwise it replies without waiting. Use, failure,
cancellation, or loss of relevance stops rechecks for that child. Scheduled automation, maintenance, system-notification, and
output-only turns never recheck. This adds no queue, wake, or automatic
follow-up owner. Before publishing a workspace snapshot, the runtime waits for
every exact resident child and checks every touched root and child for
background terminals. The lifecycle owner retains the full child set for each
root until that boundary clears, so one sibling's completion cannot evict
another. A routine checkpoint wake only interrupts that boundary wait and
leaves the App Server plus all resident evidence warm. A timeout or unsupported
lifecycle stops the exact process and fails the boundary closed. Explicit
workspace invocation abort/preemption also interrupts the wait and
synchronously stops the exact process before workspace or job-slot ownership
can be reused.
Native child completion may precede parent-side admission and remains valid
completion evidence. The first unsupported lifecycle reason is retained as a
finite `ASSISTANT_CODEX_BACKGROUND_WORK_*`
error code (outside root, reused child, malformed lifecycle, nested child,
untracked completion, interaction, or interruption). Existing container error
metadata and Worker diagnostics preserve that code without thread identifiers,
provider payloads, or another telemetry stream.

- Low hosted usage is not a proactive message. Web's existing mailbox allowance check projects an optional coarse low-capacity bit for an allowed conversation batch; the runtime binds it to the accepted input sidecar, and assistant turn context asks Murph to mention it naturally after answering the current request. No balance, price, contributor, or internal accounting reaches the runtime. The hosted developer-policy addition changes the stable assistant contract: every existing native-resume hosted conversation starts one new provider thread on its first turn after deployment, using the existing bounded committed-transcript fallback, and later turns resume that new thread. Exhaustion remains a deterministic notice because denied input cannot start a model turn. Its target is derived after the foreground checkpoint from durable provider-accepted assistant input events: direct Linq and Telegram inputs retain their exact origin; group Linq inputs additionally require exact external-thread route authority. Every accepted input must resolve to the same route, the newest accepted message supplies the reply target, and missing, mixed, or invalid provenance fails closed. The runtime does not keep a parallel mailbox route projection, and a thread-container crossing never falls back to a member home route.

Hosted mailbox payload ciphertext is retired in place at its message deadline.
An unconsumed conversation row becomes a durable content-free policy non-reply
and advances only the contiguous conversation floor; ordinary non-policy
structural tombstones have a separate bounded pruning window.

## Control Flow

1. Operators, automations, and future agent layers call `vault-cli` or package APIs.
2. CLI commands stay thin, validate input, and delegate vault/query/importer orchestration through `@murphai/vault-usecases` service/usecase modules that compose `packages/core`, `packages/importers`, and `packages/query`; inbox and parser flows continue through their owning packages. Canonical mutation flows for experiments, journal pages, providers, events, vault summary updates, and inbox journal/experiment-note promotions must route through typed `packages/core` mutation ports; CLI may keep command UI, hosted device contracts, and read-side lookup/orchestration, but it must not parse/stringify canonical frontmatter or assemble canonical write batches for those write paths.
3. Inbox capture appends the typed `ledger/inbox-captures` fact as the sole canonical intake metadata record, persists only needed raw attachment bytes from Telegram and Linq webhook chat connectors, indexes attachments, and enqueues audio/video transcription jobs in rebuildable local runtime state. PDFs, documents, CSVs, images, and other inspectable files are handed to the assistant through raw inbox paths and metadata while those bytes are available; expired raw inbox media projects as `retention_expired` with descriptors, hashes, message relationships, and retained parser derivatives preserved. Generic event/audit projections happen later only when a promotion or user-visible flow needs them.
   Parser derivatives preserved by an earlier media-byte pass remain available only until the owning message-content deadline.
4. Parser workers or parsed-pipeline wrappers consume only those media transcription jobs and publish one rebuildable, versioned result bundle per attempt.
5. Attachment prompt bundling can materialize a normalized capture bundle and image-routing eligibility metadata as rebuildable audit artifacts; live model routing/apply is removed/disabled for this hard cut.
6. Importers may parse and normalize external inputs but must never write canonical vault files directly. Provider connectors normalize upstream payloads into shared device-batch payloads and still rely on `packages/core` for canonical persistence.
7. `packages/device-syncd` owns hosted device ingestion and finite reconciliation passes. Web authenticates control routes and owns connection credentials; per-account jobs serialize token updates and canonical health writes flow through importers/core.
8. Codex App Server-backed assistant turns and outbound channel flows may persist local session metadata, local transcript files, explicit delivery bindings, auto-reply channel state, terminal auto-reply handling evidence, runtime automation execution state, accepted-input journal entries, and derived gateway conversation/message/event projections under `vault/.runtime/operations/assistant/**`, but they must not treat that state as canonical health truth or bypass canonical write boundaries for health data. Durable user-facing memory and scheduled prompt configuration belong in canonical vault records, not assistant runtime. Saved assistant session bindings are monotonic routing facts: lookup may enrich missing channel, identity, participant, or thread fields, but it must fail closed rather than silently rebinding an existing session to a different audience; conversation continuity keys therefore isolate direct, group, and indeterminate audiences even when the provider thread identifier is unchanged. Durable session files remain canonical session state. One portable `state/session-routing.sqlite` projection stores hashed exact alias and conversation-key routes plus at most 50 recent-session timestamps transactionally, while every loaded session is validated before any binding update. Migration directly converts a complete valid legacy aggregate so its effective route winners survive duplicate durable claims; missing, malformed, or incomplete routing state recovers from durable sessions. Every rebuild publishes atomically. The legacy aggregate `indexes.json` is one-way migration input for a workspace that has not published the SQLite projection and is deleted only after publication. Durable outbox intent files likewise remain canonical delivery state; one portable `state/outbox-dedupe.sqlite` projection maps hashed exact dedupe and transport-idempotency keys plus hashed foreground route, provider-message, and private-completion tags to intent ids, validates every hit against its canonical record, caps foreground candidate reads at 100, and rebuilds atomically only when missing or positively corrupt. Creates and lifecycle transitions synchronize that projection under the existing assistant runtime write lock, while quarantine and pruning remove stale owners. Deploy the projection-capable Cloudflare runner with immediate container rollout, prove its exact bundle fingerprint before assistant turns resume, and let old runners drain before either projection can publish. The first publication of either projection makes the projection-capable runner the hard rollback floor for the workspace; forward-fix rather than reopen it with a pre-projection hosted runtime, and treat a local downgrade below that release as unsupported after migration. During the audience-key rollout, the store alone recognizes the prior key format: positively direct Telegram sessions migrate in place, while legacy email or Linq sessions whose transcript audience cannot be proved are explicitly reset and their legacy lookup key is retired without deleting the old session record. The first production deploy that can write an `audience:` key must use immediate container rollout and prove the deployed runner-bundle fingerprint before processing user turns; after the first audience-scoped key is written, that bundle is the hard rollback floor because an older resolver can recombine direct and group history. This compatibility path is removable only after old runner bundles have drained and durable assistant session files contain zero conversation keys without an `audience:` segment. One-off outbound retargeting belongs on the explicit delivery-target override path instead of mutating the saved binding. Current shared assistant-engine adapters include Telegram, Linq, and generic email through an explicitly injected hosted transport; hosted runtimes own channel delivery. Hosted email auto-reply is intentionally limited to positively classified direct threads or signed hosted group routes that resolve to a current grantor and must preserve runtime-supplied ingress route authority for replies, while Linq replies reuse the inbound chat id thread binding for the local webhook-driven conversation. A signed hosted group email route is not authenticated sender proof and cannot expose private assistant style settings. Generated voice memos are modeled as assistant response media that stores only bounded ElevenLabs transcript/config metadata plus a channel transport reference: Linq attachment ids for pre-uploaded native iMessage voice memos, or Telegram delivery-time generation descriptors for native Telegram voice messages. Raw generated audio bytes are never persisted in Murph runtime state. Assistant automation admits channel input through `AssistantInputSource` and writes terminal reply/deferred/suppression evidence after accepted input is committed; inbox capture remains useful projection evidence but is not the Codex-admission gate. Hosted mailbox imported watermarks prove import only, so a Cloudflare deploy, Durable Object reset, or runner restart after import checkpointing must still replay assistant handling from assistant input plus any available raw capture evidence until terminal auto-reply evidence exists. Once conversation work is terminal locally, the runtime retains its pending-index entry and may publish the exact mapped mailbox item id only with an `idle_shutdown` checkpoint whose snapshot contains that terminal evidence or durable reply intent. In the same successful snapshot transaction, Web stamps only those same-user imported conversation rows and derives the largest contiguous stamped replay floor; a gap therefore stops `consumed_seq` even when a later item is terminal. A later server floor lets the runtime remove the retained local entry without scheduling another reply. Accepted Linq delivery additionally writes the same exact row stamp before checkpoint to close its delivery-to-checkpoint replay window, while Telegram and terminal no-reply paths receive their exact stamp at idle checkpoint. Deployed v1 pending indexes preserve their recorded IDs and recover omitted retained events only when terminal evidence already proves completion; v1-omitted nonterminal history is ambiguous and stays categorically nonreplyable. The first accepted v2 snapshot is a hard runner rollback floor because the preceding v1-only runner cannot read its cursor-bearing envelope. Restart catch-up semantics belong to ingress durability, not assistant scheduling: Telegram can replay provider backlog through update offsets, hosted email replays from durable Cloudflare mailbox ingress, and local Linq webhook delivery has no backlog if the ingress process was down when the webhook arrived. Assistant automation must stay a pure consumer of persisted assistant input plus its own persisted receipt/outbox/terminal-evidence state, while each ingress path owns its own durable backlog, backfill, or always-on persister. Canonical prompt-backed automations must declare an explicit outbound channel route and always deliver their generated response instead of storing local-only undelivered summaries. Assistant turns now bind the real current user prompt, session id, and turn id on the host side, share one CLI-first Murph runtime surface, and use Codex App Server as the transport for reaching the same canonical `vault-cli` surface through native local CLI authority. Message-triggered assistant turns use that same full Murph runtime surface rather than a bounded read-only profile, so any accepted inbound channel message can inspect runtime state and canonical vault records for the bound user and vault. Assistant runtime receipt/outbox/diagnostics mutations stay serialized under one shared assistant-runtime write lock, and due canonical automations execute through hosted maintenance for that vault.
   Message content in assistant input events and user transcript entries uses the same receipt-anchored 30-day deadline. Pending accepted work becomes terminal suppression before its content is redacted, and transcript entries persist the original receipt separately from their later transcript creation time so queue delay cannot restart the clock.

Sleep summaries extend the existing card effect with strict `sleep_summary` V1
and envelope 8 (7 is reserved). The selector-only `murph.attach_sleep_card`
accepts a local wake date; query owns adjacent stored-date selection, eligibility,
zone precedence, recovery for the selected stored date and in-window SDNN.
The host maps only canonical values, preserving missing metrics as null.
Private-direct general summaries get one card without final prose; specific
metrics, compound questions and advice remain text. The existing attachment
path owns audience, media conflict, single-card and steering protection.
See `agent-docs/product-specs/sleep-summary-card.md` for field and release rules.

Assistant response cards are singular outbox-owned presentation siblings, not a
new delivery primitive. The daily-nutrition V1 contract remains readable for
retained effects and already-sent messages. V2 keeps the same card kind and
adds canonical fiber totals plus nullable frozen goal snapshots. Targets come
only from current active canonical goals; the host derives each fresh V2
status from metric coverage and the total/target ratio through the shared
contracts helper before authoring validation. The one-message semantic status
is not persisted goal progress. Ordinary private-direct interactive turns, exact
private-direct scheduled turns, and the managed meal closeout share this one
attachment tool. Scheduled use requires saved instructions that explicitly
request a card; occurrence authority alone is not card intent. Because a card
replaces the whole final response, it is only
eligible when the card alone completely satisfies the current request. The sole
nutrition exception is a fixed first totals-only introduction frozen inside the
same outbound effect, never arbitrary analysis or a second send. New
accepted input in the same live turn invalidates an earlier card-only decision,
and attachment is rejected after the delivery context advances. Every
nutrition card copies the immediately preceding single-date canonical meal-totals read.
The existing `meal totals --resolve-goals` single-date read derives compact
nutrition goal points and provenance from one canonical goal-family scan. It
returns explicit missing, conflicting, incompatible, or capacity states rather
than values that would require conversion or invented authority. Query owns
date windows, point compatibility, the existing calorie floor, and the narrow
complete historical bundle display exception; prompts retain health
suitability, card intent, meal recovery, and explicit proposal acceptance.
The CLI can compose a new meal write with that same read using
`meal add --with-daily-totals` (also on `meal import-json`). It selects the
canonical saved event's local day and returns `dailyTotals.data` when available.
A failed summary read preserves the successful save and directs a read-only
retry; it must never invite replaying the meal mutation. This result replaces
separate save confirmation and totals reads for an eligible same-date card;
later mutations invalidate it. Meal listing reads the canonical event family
directly, preserving revision, visibility, date, ordering and limit semantics
without refreshing unrelated query projections.
Ordinary totals reads keep their existing shape. Fresh V2 authoring accepts
exactly all five null goals or all five compatible accepted snapshots; mixed
nullable historical readers remain unchanged. `missing` selects totals-only,
including a compatible subset; conflict, incompatible and capacity stay text-only.
An ordinary private meal reply, including a reply to a scheduled check-in, has
card intent but never target-setting or unrelated-meal repair authority. Explicit
summaries retain informed partial-data recovery. Complete records are not proof
that everything eaten was logged. See `agent-docs/product-specs/nutrition-totals-card.md`.
No new state or mutation owner is introduced, and any subsequent meal or Goal
mutation requires a fresh read. The optional fixed introduction uses canonical
memory/instructions; the outbox writes its Context note only after confirmed
sending, using existing confirmation retry, not at attachment or staging.
Both versions use the same deterministic text fallback, Linq capability
boundary, and existing outbox idempotency lifecycle. Hosted inbound routing
keeps the opaque conversation locator used for continuity separate from the
trusted provider reply thread. Ordinary auto-replies pass that provider route
once as a thread binding rather than copying it into an explicit target, so the
existing direct Linq chat owns native-card delivery without a reverse map or a
new-chat workaround. Same-route inputs accepted during the live turn may update
the reply message, reaction capability, and delivery idempotency inputs, but do
not recreate the explicit-target override or replace the turn's thread binding.
Linq requests static presentation (`interactive:false`) for all-null V2 nutrition
cards so an unchanged external Swift reader cannot add a goal ring or placeholders.
All other existing cards retain interactive transcript rendering. A recipient with
the shipping Messages extension sees the extension-owned SwiftUI balloon; a
recipient without it, including Messages on macOS, sees a provider-owned static
layout with a generated image that mirrors the same compact native presentation.
Goal-aware nutrition images retain the calorie ring and metric row while remaining
rectangular so the provider owns the outer mask. The installed Messages
extension retains its native icon and interactive identity. The provider
request omits the optional App Store id, so app-absent static cards receive no
provider app art; every static bitmap embeds the checked-in canonical Murph
mark in the native 36×27pt upper-left badge footprint instead.
Their concise native caption keeps only the date and meal count instead of
repeating visible totals or target amounts. The static default mirrors the
native visible hierarchy without repeated direction labels; the safe text
recovery retains the complete status meaning outside the bitmap.
Goal-aware null, incomplete, and unavailable goal states retain a neutral ring.
Totals-only images omit the ring and target judgments, retaining the same
compact calorie and macro hierarchy without explanatory headers or disclaimers.
Their provider caption uses the same short date and meal count as goal-aware
cards. Subcaptions carry only actual partial-total coverage or the selected
fixed optional introduction; complete cards otherwise have no subcaption.
Compact-table images retain the table grid or workout progress and exercise rows without a
large empty icon gutter. Their compact grid typography keeps short comparisons
under one shared header, while stacked generic fields place each measured
header above its full-width measured value so contract-valid tokens remain
contained. Generic provider chrome keeps only the title; structured-workout
chrome adds derived progress. Neither repeats the raster's rows or sets.
Complete semantic text remains available through the deterministic text
renderer and value-free recovery fallback.
The nutrition image derives a quantitative calorie arc only from a complete
total and an assessed non-null goal; V1 and goal-aware partial, null-calorie-goal,
and unavailable-status snapshots retain only the neutral ring track. All-null
V2 totals-only snapshots have no ring. The extension
URL keeps the immutable V1, V2, V3, V4, or V5 snapshot in a bounded Base64URL
fragment that the extension decodes offline. The static image URL carries that
same bounded presentation envelope in one queryless path so the Web image route
can render it and Linq can rehost it. V3 strips its canonical tracking reference
before either encoding, and V4 contains no canonical event reference or write
authority. Encoding is not encryption: either representation may contain only
the same private-direct card values and never member identity, canonical record
references, credentials, or other authority. The image route performs no
database or remote read, writes no application log or analytics event, returns
private no-store/no-index headers, and rejects malformed input before reading
render assets. The fallback body remains value-free and derives a stable preview
label from the validated card kind so Messages can distinguish nutrition,
workout, generic-summary, and challenge-standings cards without exposing card
values or triggering Apple data-detector downgrade. The label carries no
additional instruction. When native-card capability is unavailable or the
provider definitively rejects the card before acceptance, the existing outbox
delivery path replaces it with the complete deterministic semantic text. No
persisted card state, authenticated card API, cleanup owner, extension network
read, or second queue exists.

Telegram exercise routine cards use the same singular outbox effect through a
dedicated model tool so both model-facing schemas stay below the Codex
compaction limit. Authenticated direct and group Telegram turns may expose that
tool. Linq/iMessage does not expose it and keeps its existing catalog
response-media path for visual movement guidance.
The frozen V1 snapshot contains bounded localized labels, concrete cues, honest
per-exercise and transition timing, and only catalog-backed public exercise
image URLs with their alt text and provenance. Image provenance uses the
returned catalog item ID plus the image's one-based position in the returned
array, so it is stable and directly constructible from `exercise show`. Timing
remains model-authored presentation. Shared agent guidance requires the stated
total to match the visible work without adding a second runtime truth owner.
Telegram projects any response-card kind into one Bot API rich message. Routine
cards use collapsed exercise details with a per-exercise slideshow when catalog
images exist. A definitive non-retryable rich-message rejection in a valid
Telegram `ok: false` response can fall back to the deterministic card text,
which must fit one 4,096-character Telegram message before rich provider entry.
A valid retryable Telegram rejection proves non-acceptance and returns to the
existing outbox retry owner. A transport failure or response without a valid
Telegram success or rejection envelope is ambiguous, becomes terminal, and
cannot release the effect for replay. The same envelope rule applies to existing
Telegram text, photo, and voice sends because all four operations are
non-idempotent and share the provider outcome resolver. Linq keeps its existing
native nutrition and compact-table cards. New Linq/iMessage exercise turns use
the existing response-media path;
the deterministic routine text remains only compatibility behavior for retained
card state. The card still cannot coexist with response media, and no new queue,
persisted state owner, callback action, or mutable message state exists.

Authenticated direct and group Telegram turns can also attach one
model-authored rich-content card when structure makes the complete answer
easier to read or use. Specialized cards remain useful presentation options,
but they do not exclusively own a layout or content category. The model may use
one that fits or compose bounded Rich HTML for a custom or mixed layout.
Presentation choice never weakens canonical data or safety workflows for
nutrition and tracked workouts. Contract parsing rejects explicit links and remote media,
provider fetches, unknown tags or attributes, malformed nesting, oversized
tables, and content whose derived text exceeds one Telegram fallback message.
Its Telegram projection sets `skip_entity_detection` so plain domains,
email addresses, mentions, hashtags, commands, and phone numbers stay text.
Trusted code derives that fallback from the accepted HTML, so the model cannot
provide a different fallback copy. The card then uses the existing response-card
effect, Telegram projection, provider entry, and outbox lifecycle. Group access
uses the existing authenticated Telegram room route and exposes only the
presentation-only Telegram tools, not private semantic cards. One shared
audience predicate admits those two card kinds at outbox creation, persisted
intent parsing, and hosted delivery parsing. After the first group presentation
card is persisted, this audience-capable runner bundle is the rollback floor
because the preceding strict readers reject the non-direct card. A defensive
Linq path renders deterministic text and never attempts a Messages card. No new
delivery or persistence owner exists.

Assistant image media has an explicit public/private type boundary. `image`
contains an intentionally public fetchable URL, while `vault_image` contains a
normalized vault ref plus hash, size, filename, and allowlisted image MIME
metadata for Murph-owned private bytes. Because a model relays that descriptor,
the attachment boundary reloads the selected vault ref and derives canonical
byte metadata before accepting response media. The trusted descriptor survives
outbox persistence and restart, and final delivery reloads the bytes again to
prove they have not changed before provider dispatch. Signed or short-lived
URLs are delivery capabilities, not valid private-media storage
representations.

Provider-native thread continuity is not a delivery ledger. Preserve a resumable Codex thread even when `finish_without_reply` or delivery-context filtering means its internal history differs slightly from the durable semantic transcript, and preserve it after authenticated private reads. Runtime-owned capability URLs belong only to the ephemeral delivery response: do not put them in the durable assistant transcript, fresh-thread replay, stale-resume fallback, or provider-native turn. Do not clear or abandon provider continuity as a privacy or delivery-reconciliation mechanism; enforce privacy at authority, output, logging, and snapshot boundaries instead.
Hosted group-email assistant replies use the assistant outbox as their single durability owner. The parent effect resolves authorized group members and creates privacy-blind, member-scoped child intents before it is considered sent; the no-send parent planner remains replay-safe through bounded response-body and partial child-intent persistence failures until that durable expansion completes, and stable per-member dedupe fills only missing children after a restart. Each child resolves only that member's current authorized address at delivery time. A deleted group or child whose recipient authority has changed before the provider call is durably abandoned with a typed authority-superseded reason, and transient failures proven to occur before provider entry remain retryable across the runner response boundary, while a lost internal response or liveness failure after the recipient-scoped provider request starts is terminal ambiguity. Successful siblings remain durable when another recipient fails, and an ambiguous child send is recorded terminally instead of replaying the whole group. Production Worker config embeds the prepared runner bundle and source fingerprints, while the bundle manifest embeds the checked-out public Murph base commit used for release correlation even when the protected private workflow composes private runtime assets into that checkout. The source and bundle fingerprints identify the resulting composed artifact, and production deploy validation rejects missing or malformed public release provenance. Every warm or cold runner must report the exact fingerprints before a user workspace invocation is admitted, and deploy smoke also compares the public release SHA. A stale warm shell is replaced; direct cold readiness may replace one stale bundle/source image inside the same lifecycle operation and original caller budget, but neither attempt receives user work until the exact architecture and fingerprints pass, and any second mismatch still fails closed before post-deploy smoke completes.

The hosted pending-input v2 index persists a capped exact-ack batch cursor in
the same workspace snapshot. It rotates later idle checkpoints without
deleting selected terminal entries until Web's contiguous consumed floor
covers them, so a blocked earlier sequence cannot starve later terminal rows.
One fixed-size, rebuildable image-completion hint lets ordinary foreground turns
avoid reading that growing canonical index. The pending-index owner publishes a
positive hint first and clears it only after canonical state, so interrupted
writes can cause only a safe false positive; a missing hint is rebuilt once
from the canonical v2 envelope.

That durable v2 envelope makes its producing runner a hard rollback floor once
the first matching workspace snapshot is accepted.

9. Query/export paths are read-only and must not mutate canonical vault state.

The legal-consent subroute inside the companion namespace is shared by the iOS
and Android apps. It records the server-owned `native-companion` source because
The first-party session authenticates the member but does not attest the requesting platform;
client-supplied platform labels are not audit authority.

10. Hosted health-data processing authority is the current
`hosted_consent_grant` row for `launch.health-data`. Only an explicit
`revoked` row pauses processing; an absent legacy row is not withdrawal.
Settings writes revocation before the required runtime barrier and before
best-effort source and meal-photo cleanup, so AI admission, message append,
runtime usage, source connection,
webhook, scheduled-sync, and companion boundaries fail closed independently.
The external retention tick redrives remaining clinical, device and meal-photo
cleanup last once revocation is an hour old, with the same age gate on device
connection updates. Selection
only nominates; each cleanup step rereads consent, and clinical disconnect
timestamps stay fixed across retries. This adds no stop or cancellation beyond
the existing withdrawal cleanup.
Before withdrawal succeeds, Web invokes a Vercel OIDC-authenticated Cloudflare
control route whose per-user Durable Object operation serializes with every
runtime ensure, re-reads the Web-owned grant through the signed callback, clears
the execution write fence, and destroys the runner container. Every later
ensure performs the same grant read before starting or waking work. Renewal
waits behind that stop before committing its new grant, then signals the
existing Temporal workflow. Cloudflare persists no consent projection or
second product authority.
Withdrawal retains the account, subscription, and stored data. Export reads the
latest available retained vault replica without waking the paused runtime.
Renewal reuses the existing consent documents and grant owner; disconnected
providers require their ordinary explicit reconnect flow.

The historically named `ActiveHostedMemberAccess` helpers own product and worker
admission. Real people retain access with canceled, paused, unpaid or past-due
billing. An incomplete account retains access only with existing activation proof
(a member-activated mailbox item or all four active crypto-domain roots), or valid
Family sponsorship. Never-activated signup and suspension remain excluded.
The pure projection leaf imports only Prisma; store-backed activation readers
remain with activation. Product state reads query proof only for incomplete
accounts. Settings snapshots retain their existing incomplete refusal without
additional relation reads. Prisma, batch and SQL projections agree; device selection,
handoff recovery and home-line occupancy apply eligibility before page limits.
Synthetic containers retain strict own-active/Family owner or leased-participant
sponsorship and exact-pair game access. Duplicate game rooms retain their frozen
primary allowance beneficiary. Product access never supplies AI allowance,
welcomes, referral qualification, or complimentary physical-note funding.
Linq chooses the existing billing notice from its separate strict AI decision
for home and new direct chats, without binding or queueing denied input. A
notice-free denial discards established-member input; product members cannot
fall into first-contact or instant-start onboarding. Email conversation routing
remains strict at both entrypoints. Native Telegram welcomes check strict person
eligibility before sending.
Clinical transport uses product access with its existing consent and suspension
floor, including locked egress checks; daily admission additionally requires
launch consent. Clinical enrichment remains AI-gated. No billing writes or new
Starter grants accompany these reads. Companion heartbeat and push-route
registration apply product authority under member and sponsorship locks; runtime
presence still requires its callback fence.

This Web-only rule changes no wire fields or runner behavior. Existing runners
can process device imports while AI is denied; deterministic member actions and
preferences still follow their separately deployed execution classification.
Inactive AI allowance can request a 15-minute reconciliation retry, which is not
runner admission. Canonical workspace retention and checkpoint recovery remain
independent of billing lapse, with consent, suspension and fencing preserved.

Native companion account admission is a bearer-authenticated member lifecycle
boundary, not a device-sync lifecycle boundary. `POST
/api/device-sync/companion/admission` accepts only an optional validated IANA
time zone, delegates canonical identity creation/recovery, historical launch
consent, untouched-member starter-usage enrollment, and product-access assertion
to the existing companion member-access owner, and returns only the fixed
non-identifying success response. A consented fresh companion activation with a
verified phone may enter the canonical signup-welcome path. Exact-member
binding, signup idempotency, home-line health, and proactive capacity remain
owned by the existing starter enrollment, line reservation, and welcome
services. Activation and later verified phone/email connections share one
channel-welcome producer contract: one mailbox and outbox key per member,
channel, and destination identity. Activation queues both available channels
in its transaction. Later connection, authenticated completion, and companion
admission reuse those keys; ordinary authenticated Web entry also repairs
missing phone routing before projecting contact actions. The member lock
revalidates access and identity and prevents duplicate capacity claims.
Phone-welcome entry first uses one metadata-only member lookup to exclude
suspended accounts, accounts without a verified phone, and accounts with a
current or pending Linq conversation lookup key. These no-op visits do not load
the recovery owner or decrypt a full member snapshot. Candidates retain the
existing live identity, access, and deduplication checks under the member lock.
Active ingress encryption roots, plus active control roots for phone routing
writes, are prepared before the short database transaction. Line reservation
and mailbox append commit together, then runtime is signaled.
No connection creates a second activation or onboarding follow-up. The separate
founder email retains its existing signup and later email-link behavior: the
settings path requires an active account younger than fourteen days and no
prior send attempt. Its existing best-effort provider call and dedupe owner
remain independent of Murph channel greetings.

At execution, canonical direct channel welcomes inspect the existing imported
conversation watermark. No prior conversation input preserves the exact signup
welcome; prior input selects a brief contextual greeting through the existing
output-only private continuation profile. Context contains at most sixteen
direct sessions, each read through a 16 KiB transcript tail, then the latest
eight excerpts capped at 800 characters. Group and unknown audiences and
outgoing-only sessions cannot supply context. No tools, private-memory reads,
resumable provider thread, or additional delivery authority are granted.
Existing outbox intents are reused on retry, including legacy welcome keys
only when their bound destination agrees. An email welcome, including a retained legacy welcome,
never follows ordinary email retargeting to a different verified address, and
replies to a previous email cannot suppress a greeting on the new destination.
Deploy compatible runtime key readers
before Web emits destination-scoped keys; old keys remain valid. Reverting the
reader after new keys are emitted is not a safe standalone rollback.

Exhausted proactive capacity does not block activation: Web still
assigns an eligible home line without a proactive text welcome, preserving the
inbound-first messaging path. An existing eligible assigned number stays fixed
while proactive capacity is exhausted; verified phone changes clear old-phone
chat authority while preserving that number and email-based iMessage bindings.
The assigned number remains available to native
onboarding's Text Murph action and contact card; exhausting proactive capacity
does not remove those entry points. If no line is currently assignable, activation
still succeeds without assigning a line. A later provider-attested direct
message from the exact active member may bind the contacted managed line when
the existing reply-egress policy permits it, even when that line is in the
at-risk or delivery-warning posture that excludes proactive outreach. The
binding and encrypted conversation mailbox append remain one Web-owned
transaction; unmanaged, ambiguous, disabled, flagged, critical, unhealthy, or
structurally unavailable recipient lines cannot establish this exact-line
authority, and ordinary fallback selection remains fail-closed when no eligible
line exists. Member activation persists the canonical onboarding start at the
activation timestamp. Its accepted mailbox envelope carries the optional direct
follow-up route separately from the optional signup welcome. The managed
follow-up reconciler is the sole lifecycle owner for creation, migration, and
closure; both activation and ordinary managed maintenance use it. Activation
retains its mailbox item and original route until that reconciliation finishes,
so silent Linq and email signups do not depend on another inbound message.
Telegram activation remains silent. When no direct route exists yet, the saved
onboarding start lets ordinary managed reconciliation enroll the first later
deliverable direct route within the original activation window.

Foreground input preempts activation through the existing resumable system
mailbox path, including the member-maintenance pass after a reply. Follow-up
creation checks foreground priority between prerequisite reads and complete
canonical source/cursor writes. A yielded partial creation remains the existing
finite source until its original occurrence cursor is durable, then reconciliation
publishes recurrence. It never leaves detached writes running beside a reply.
The pending mailbox and existing managed-setup wake ladder own continuation;
there is no new enrollment flag, route store, queue, or scheduler. Exceptions
retain normal mailbox retries. Hosted route validation applies to both initial
creation and resumed reconciliation. Canonical slug identity and onboarding state
preserve paused, completed, archived, and expired follow-ups.
The automation has at most one low-pressure opportunity on
each of the next three local days and the existing completion, decline,
response, suspension, and expiry stops. The companion path does not send the
separate signup welcome email. A committed activation whose runtime wake is not
accepted returns a retryable admission result; replay re-signals only that
member's exact still-pending Starter activation mailbox item. On failure it
preserves the stable native
login, consent, access, suspension, and alternate-sign-in identity-conflict
outcomes. Every other retryable owner failure becomes
`COMPANION_ADMISSION_RETRYABLE`, while every remaining terminal setup failure
becomes `COMPANION_ADMISSION_SUPPORT_REQUIRED`. This closed public vocabulary
keeps hosted lifecycle internals out of the Android contract; the client may
retry only the retryable outcome and must not loop the terminal support
outcome. The route must remain outside shared device-sync public ingress and
may not create, resume, reactivate, or otherwise mutate a Junction connection.

Lower-level hosted browser assertions share one exact replay horizon: an
integer-second `exp` is first invalid at `(exp + 61) * 1000`, every earlier
millisecond remains admissible, and new nonce rows persist that first-invalid
instant. Request admission performs one primary-key insert, treats only the
exact nonce conflict as replay, and uses the database clock to refuse a delayed
first admission at or after that persisted horizon while retaining the row as a
replay tombstone. The bounded hourly nonce-retention owner
removes only stored expiries at least 61 seconds behind `now`, protecting
legacy raw-`exp` rows while intentionally over-retaining new-format rows for
61 seconds.

11. The hosted `apps/web` control plane accepts provider OAuth and webhook traffic plus authenticated browser and agent control traffic, keeps provider tokens away from browsers, records sparse routing and token-audit state, and owns the hosted member slices plus all hosted control-plane facts in Postgres. Hosted onboarding uses canonical member/contact owners in Postgres; `HostedMemberIdentity`, `HostedMemberRouting`, `HostedMemberBillingRef`, and `HostedMemberEmailAuthorization` retain their domain facts. Better Auth owns primary login and renewable browser/native sessions through the closed encrypted `HostedAuthRecord` adapter. Session-bound passkeys authorize sensitive mutations independently of login. The only human browser wearable-management surface is `/api/settings/device-sync/**`, and browser assertion routes such as `POST /api/device-sync/agents/pair` must still rely on short-lived signed assertions with consumed nonces. Native iOS and Android device-sync routes under `/api/device-sync/companion/**` authenticate with a prefixed first-party token in `Authorization: Bearer` through the same encrypted session owner as browser sessions (no cookie fallback). Before minting a Junction SDK sign-in token, the companion sign-in route accepts only the closed `ios | android` platform union and applies lifecycle intent against durable connection state through the shared device-syncd ingress path: known same-member passive repair sends `resume` and requires exactly one established row; fresh or unproven legacy iOS installation omits intent, under which durable state resumes exactly one established row or establishes only when zero provider rows exist; and terminal or ambiguous state rejects without mutation. Android's visible Connect Health Connect action and a future visible hosted-health/Junction Reconnect action may send `connect`; passive launch, foreground return, and data ingress may not. The route returns the short-lived token exactly once without logging or persisting it. Companion status may scope to a normalized Junction source. `DeviceSyncSignal.sourceProviderSlug` records that source only when the provider-owned webhook parser identifies an actual data-bearing source; data-less historical completions, lifecycle events, and legacy rows keep it null. Source-scoped status filters both connected-source availability and receipt timestamps, so those null-source rows cannot make Health Connect borrow Apple Health success. The companion health-metadata route accepts only bounded versioned Recovery/Strain records with client-hashed identity inside a 366-day history horizon and 24-hour future-clock allowance, caps pending payloads at 16 per connection, stores each accepted batch as one encrypted dirty payload on the active member-owned Junction runtime lane, and emits a value-free mailbox wake. That active connection is the ingestion authority; source rows are projection evidence used only to disambiguate multiple active Junction lanes, not a prerequisite for the zero-provider-row omitted-intent bootstrap. `device-syncd` validates the closed payload again, preserves Apple HealthKit as canonical provenance with only an unverified WHOOP-metadata hint, and canonical health writes still flow only through `packages/importers` and `packages/core`. The sole pre-login exception is `POST /api/device-sync/companion/auth-diagnostics`: it accepts only a small allowlisted auth-failure envelope, uses the same closed optional platform union with legacy iOS defaulting, re-sanitizes the bounded provider message, writes one structured hosted warning, and applies per-client plus aggregate in-process throttles without persisting identity or contact data. Vercel WAF owns the cross-instance production rate limit for that route; the in-process window is a bounded fallback, not shared enforcement. Hosted onboarding Linq and Telegram webhook ingress verifies provider payloads in the route/service, stores sparse routing in hosted member owner tables, records quota counters where applicable, appends one canonical encrypted `conversation.message` mailbox item with channel-specific payload detail, and signals the per-user Temporal runtime workflow with no raw payload. Cloudflare Email ingress verifies either a current signed reply alias or the legacy fixed sender route plus trusted sender authentication before storing an encrypted raw message, appending the canonical mailbox item through a signed Web callback, and signaling the same pointer-only Temporal workflow. Mail to the canonical public bootstrap address instead terminates before full MIME parsing or persistence, sends only a bounded sender candidate through a fixed-principal callback, and lets Web issue a fixed private continuation to the current verified address; the member's reply through the current signed alias is the first assistant turn. Raw provider bodies, raw email messages, message content, verification headers, and provider secrets are not Workflow inputs. Cloudflare-bound hosted execution from exact message ingress and onboarding activation must first append encrypted hosted mailbox rows in the same transaction as the originating state mutation. Device-sync webhook freshness records trace/audit plus per-connection dirty state, appends one bounded `device-sync.wake` mailbox handoff on clean-to-dirty transitions, and completes trace acceptance in the same transaction. The runner pulls dirty rows through signed callbacks only when no fresh conversation input is pending. Hosted Linq, Telegram, and email ingress routes return success after durable classification/append or intentional ignore; post-append Temporal signal failures are logged as best-effort handoff failures instead of forcing provider retries. Device-sync webhook routes return success after durable trace/dirty acceptance; post-commit clean-to-dirty Temporal signal failures are logged as best-effort handoff failures, with no Vercel dirty-sweeper cron cadence and no dirty-row recovery sweep beyond releasing bounded routine Junction wake deadlines. The Temporal-owned global recovery reconciler keeps due-reconcile discovery separate, while its existing shared mailbox-handoff sweep re-signals one exact unconsumed `device-sync.wake` pointer per user alongside the other durable mailbox candidates. Mailbox event-id dedupe and Temporal signal coalescing keep duplicate attempts safe without a mailbox-lag cron or pending-handoff reconciler. Web does not own message-processing completion, assistant channel enablement state, same-conversation turn revision, outbox finalization, or internal runtime timers; those remain inside the restored local runtime checkpoint. Hosted device connection persistence stays provider-generic, hosted registry assembly should reuse the shared `device-syncd` config/factory seam, and provider-specific webhook-admin secrets must stay on provider-owned config rather than generic hosted env shapes. Hosted webhook receipts remain retry journals for receipt-local side effects only, not a second dispatch lifecycle owner. Stripe webhook ingress verifies the event and writes minimal receipt state synchronously, then starts a Vercel Workflow with only the Stripe event id; that workflow uses one event-id step to invoke the receipt-owned attempt, re-fetch Stripe, commit billing plus inline `member.activated` mailbox facts transactionally, provision activation-time crypto after commit, and signal Temporal. The receipt retains required activation pointers and completes only after acknowledgement. Its retry eligibility and backoff are authoritative; the workflow has no independent retry loop. The minute cron dispatches bounded due receipt IDs through the same transport. Step inputs and outputs remain pointer-only. Preserve prior deployments until their pinned Stripe runs drain because older completed receipts can still depend on those runs for activation. Raw Stripe request bodies, signatures, customer objects, and invoice objects are not Workflow inputs or step outputs. Billing remains monotonic: starter access is activated only by the Web-owned non-expiring starter-usage enrollment service, while `invoice.paid` is the sole positive Stripe subscription-entitlement source. A Family-sponsored direct loser is canceled or refunded only while holding the Family owner lock before the member lock and revalidating the exact active membership, paid Family subscription, and direct Stripe identity; an authority change leaves the receipt retryable and preserves the Checkout attempt so replay can bind direct billing. Paid allowance still requires the paid phase from an accepted invoice, and hosted UI or API reads should follow eventual execution state rather than synchronous Cloudflare responses. Usage-credit Checkout is a separate one-time payment branch: reconciliation verifies the frozen purchase against live Session, line-item, PaymentIntent, Charge, Customer, currency, and mode facts before appending one grant. Browser return and status state never grants credit; an authenticated cancel return may re-fetch and idempotently expire only an open unpaid Session. Matching usage-credit refund or dispute events are intercepted before subscription handling; live re-fetched financial state appends capped signed `refund_adjustment` or `dispute_adjustment` entries under the beneficiary lock, while failures remain in the durable event retry lane and never suspend entitlement.
Inactive-to-active billing and Family access restoration is also a
Cloudflare-bound execution boundary. The Web owner appends one deterministic
no-payload `runtime.maintenance-requested` mailbox item in the same transaction
as the access change. Its exact-pointer Temporal signal is only a latency hint:
the existing bounded mailbox-handoff sweep owns recovery, and Stripe receipts
retain restoration pointers through exact replay. Ordinary active-to-active
billing updates append no restoration item.

A Family owner membership is sponsorship authority only when its group has paid
billing authority or a Checkout claim that can still produce it. A never-paid,
owner-only draft with no invites, capacity, subscription, Customer, billing
period, or live Checkout claim may be removed by the authenticated owner, or
atomically after that owner accepts another Family invite. Invite acceptance
claims the invite and writes the destination membership before deleting the
exact inert draft in the same transaction. An open Checkout must first be
retrieved and expired outside the transaction; completion, replacement, or any
new billing or group authority wins the locked revalidation and preserves the
group. An idempotent duplicate Session response that binds late is reconciled
against the exact durable group subscription before cleanup; completed provider
authority is destructively closed only when the original group is proven
absent. If cleanup committed but its response was lost, the explicit recovery
request returns the same validated first-party invite without recreating state.
Both explicit invite recovery and the rendered manual-abandonment action carry
the projected group plus nullable Checkout-attempt identity through the route
and abandonment service. Every abandonment caller must supply that exact pair;
either identity changing rejects before provider cleanup or a database
transaction, so an older request cannot consume a replacement Family checkout.

Direct saved-card funding remains inside that same one-time
usage-credit branch. Reconciliation accepts only the exact PaymentIntent
durably bound to the purchase, re-fetches its amount, Customer, environment,
purpose/version metadata, status, and Charge, and then calls the same grant,
refund, and dispute owners. Browser state and synchronous PaymentIntent
responses never grant credit.

Stripe failure email is a best-effort observability projection at these shared
Web-owned boundaries, not a billing owner. A provider rejection that aborts
the complete website or assistant billing action, a new verified canonical
payment-failure event, and the first failed local event-reconciliation attempt
schedule a plain-text Resend alert through the existing operational sender and
recipient allowlist. Checkout ownership spans its mandatory price read,
customer provisioning, saved-card preparation, and Checkout Session
creation/resume. Paid-plan upgrades, paid-trial transitions, and scheduled plan
switches own their complete provider-backed action in the same way; individual
SDK calls do not independently own email. The
Family direct-paid action derives one complete provider-effect identity from
the current plan, current Price, target Price, and seat count, and a stale
Session restart rebinds reporting to the replacement checkout attempt. Paid
Family capacity changes reuse the exact capacity-update idempotency identity;
member-tier swaps reuse their persisted transition identity. Provider failures
abort those complete actions and alert once, while already-applied capacity,
successful updates, and domain-only conflicts remain silent. Explicit
group-sponsorship recovery is another checkout action owner; a capacity-only
reactivation makes no provider request and remains silent. Family checkout
returns a Murph redirect that performs one final mandatory Session read; a
provider rejection there reports only after the unique blind Session key still
resolves to a current checkout attempt, so unknown or stale public IDs remain
silent. The
central Stripe diagnostic logger is not alert eligibility because cleanup races
and recovery reads also log safely absorbed rejections. Alert content is
limited to bounded error tokens, operation/event type, an opaque stable
operation-attempt or Stripe request/event correlation, HTTP status, and
live/test mode. When an SDK adapter replaces a raw provider error with a hosted
error, only the validated opaque Stripe request id crosses that internal
boundary in a frozen non-serialized correlation record; client-visible details
retain only request-id presence. Member identity, contact details, checkout
contents, raw errors, and provider payloads are excluded. The correlation
parser is a dependency-free Stripe
field boundary: the general onboarding runtime stays free of `server-only`,
Next request-lifecycle, and alert-delivery imports because production migration
line sync and standalone Stripe tooling also import that runtime. Stripe
receipts retain retry authority, and alert configuration or delivery failure
cannot alter checkout results, webhook
acknowledgement, entitlement, or reconciliation state.

Positive Stripe payment email is a separate receipt-owned operational
projection. After canonical reconciliation accepts a positive non-renewal
`invoice.paid` amount or fulfills a usage-credit Checkout or saved-card
PaymentIntent, the same receipt must send one plain-text email before
completion. This covers subscription creation, paid plan-change invoices,
recurring usage invoices, and one-time or automatic usage purchases. All
`subscription_cycle` invoices, zero-dollar invoices, and plan changes
that collect no money remain silent. A receipt-local sent marker
and event-derived Resend idempotency key prevent replay after provider success;
configuration or provider failure leaves that receipt retryable while the
already-committed billing, entitlement, and usage-credit result remains intact.
Eligible payment categories reproduce their notification candidate on retry.
The notification and the receipt's existing post-canonical effects are separate
attempts inside that one owner: failure of runtime recheck, sponsorship,
cleanup, or member email work cannot suppress the payment email attempt, and
payment-email failure cannot suppress those effects. Both attempts start before
either is awaited, so Resend latency cannot delay paid usage recovery and a
stalled post-canonical effect cannot delay the operator notification. Peak new
concurrency is bounded to one payment-email request plus the existing single
post-canonical effect chain. If both fail while the sent marker is absent,
the existing runtime-recheck pending code takes precedence because replay
consumes it to reconstruct a direct-paid wake; the absent sent marker still
retries any reproducible notification candidate on that receipt. Other
simultaneous failures retain notification priority so a poisonable cleanup
cannot suppress unmarked email.
After the marker exists, the other effect retains its existing retry and poison
policy.

If reconciliation also commits one or more activation mailbox items, it stores
their exact pointers on the same receipt in the activation transaction. Every
positive-payment attempt rehydrates any retained pointers and hands them to the
existing activation-wake owner before notification work, including replay after
the sent marker already exists. Activation commit, provider delivery,
sent-marker persistence, and receipt-completion failures therefore cannot
overlap in a way that loses the activation handoff.
The projection includes only amount, currency, a bounded payment category,
event type and time, live/test mode, and the opaque Stripe event id. It never
reads or includes member/customer identity, contact details, checkout contents,
or raw provider payloads.

Linq `message.received` audience selection uses the verified provider payload and
canonical thread ownership, not an HTTP refresh on every direct message. An
explicit `chat.is_group: false` is direct only when no durable group route was
observed. A signed group flag or an existing group route selects the group
container; the planner repeats the route lookup under the chat ownership lock,
so a group route committed after preparation also wins before private-member
admission. Missing or unrecognized directness still requires the bounded chat
summary lookup: a member/home binding identifies an owner, not an audience.
New group setup retains roster reads for participant and setup authority; those
reads are not ordinary direct-message classification.

Web's crypto owner (`domain-root-store.ts` / `domain-root-unwrap-cache.ts`)
may reuse successfully unwrapped **ingress** root bytes across requests in the
same process. The process cache has a fixed, non-sliding 30-minute lifetime per
successful entry and FIFO capacity of 128 roots (4 KiB of owned plaintext root
material, apart from request/caller copies). Its identity hashes the complete
verified envelope, including member, domain, root, generation, wraps, contexts
and authority signature, plus the loaded environment, Web wrapping key and
authority verification keyring; the KMS client must also be the same owner.
The existing `env.ts` configuration lifetime remains unchanged. Changed local
crypto context misses the cache; malformed envelopes and disabled/unknown
signers fail before reuse. No active-root alias, row status, decryptability,
member access, routing authority or prepared token is retained there. Each new
request still reads current root metadata and verifies its envelope and expected
wrap; transaction owners retain their locked authority revalidation and
provider-disabled gates. A process hit is never a substitute for preparation.

The cache owns independent key copies, zeroized on FIFO eviction or expiry.
Unreferenced expiry timers erase idle entries, and monotonic deadline checks
reject expired reads even when timers were delayed; a frozen process can only
perform erasure when its event loop resumes. Request-scoped masters still wipe
at scope end and callers still receive independent buffers. Only successful,
32-byte, non-aborted unwrap completions are admitted. Concurrent cold requests
may each call KMS: no cross-request in-flight promise, cancellation, failure or
retry state is shared. Control and device roots remain request-local and Web
still cannot unwrap runtime roots. This is a best-effort **same-Web-process**
hit, not a guaranteed hot-workspace hit: hosted runtimes are separate processes.
Durable envelope/AEAD message encryption is unchanged; the explicit plaintext
retention and provider-policy revocation tradeoff is owned by
`agent-docs/SECURITY.md`.

Hosted thread routing prepares thread-container domain envelopes, delivery-route
ciphertext, and mailbox ingress roots before the planner transaction.
Telegram sender authority and Linq pending-contact authority resolve
contact-privacy rotation candidates through blind routing indexes to core
member state only; they do not select or decrypt private routing fields.
The Linq AT_RISK home-line and recovered-setup paths genuinely inspect private
home-line state before `BEGIN`; those speculative reads retain a failed root
unwrap only in the existing request-scoped cache so their authoritative
transaction rechecks fail locally instead of repeating KMS under a connection
or authority lock. When an opted-in speculative batch fails during envelope
metadata lookup or verification, it retains that same rejection for every
affected uncached root reference. A later mixed cached-and-uncached request
observes cached failures before starting new metadata or provider work.
Boolean active-access gates select only a matching member ID in one database
statement, composing the canonical direct/Family/owner predicate with the
current participant lease predicate. They do not hydrate access-state relations
or cache authority. Callers that need the access state retain the full reader.
Established Linq direct messages resolve a blind-index/member-id target and
prepare the required mailbox ingress root plus the observed raw routing
record before `BEGIN`. For a provider-attested direct message whose current blind
chat, recipient-line, and participant indexes exactly match a home binding with
no pending state, preparation derives the route from those incoming values and
skips control-root preparation and private routing decryption. The transaction
still checks for competing pending bindings before retaining the home binding.
Changed routes, pending conflicts, access changes, and Family transitions use
the existing bounded retry with full control-root and private-routing preparation.
Other direct routes prepare both control and ingress roots as needed.
They do not load or compare a full private identity
snapshot unless Family acceptance/replay consumes it. A positive member ID
already discovered for an opener-continuation claim seeds only the first direct
preparation attempt; misses, retries and later plans resolve again. The transaction still
locks identity authority, repeats blind identity/home ownership lookups, and
revalidates member, route snapshot, access, and root authority. Preparation is
not an authorization cache. Established Linq and Telegram group routes also
retain the exact observed delivery-route ciphertext,
prewarm both the active control root used for replacement sealing and any
decrypt-only control root named by that ciphertext, and prewarm the mailbox
root. For an eligible unbound group, Web generates the
synthetic member id, prepares all four domain-root envelopes, pre-seals the
delivery route, and prewarms the prepared control and mailbox roots before
`BEGIN`. Parallel route/mailbox preparation and four-domain candidate
preparation preserve the first observed failure but drain every started sibling
before opening the transaction or finalizing request-scoped crypto state. These
reads and crypto results grant no authority: the planner repeats
route, identity, activation, access, line, pending-setup, and participant checks
inside the transaction. A new route then commits the synthetic member,
prepared root envelopes, container, unique external-thread route, and activation
mailbox wake atomically using the prewarmed ingress root. A version-independent
raw-thread advisory token serializes creation and refresh across privacy-key
write versions; the versioned unique external-thread identity remains the
same-version conflict backstop.
After taking that token, refresh compares the locked row with the exact
pre-transaction ciphertext before demotion, mailbox work, or route decryption.
If the route changes after preparation, Web rolls back and performs at most one
fresh prepare-before-transaction attempt. Consumed Linq group-reaction staging
uses the same authority boundary outside the planner: it reads the exact
canonical route and active container access, unwraps the selected container's
active mailbox ingress root before `BEGIN`, then locks chat ownership, the route
row, and ingress-root authority while rechecking the exact route fields, access,
and `rootKeyId`. A route or root change gets at most one fresh preparation
attempt; a preparation/provider/KMS failure opens no transaction. The ordinary
consumed-mailbox append then reuses the scoped root for local sealing, and its
runtime signal remains post-commit. Matching valid ciphertext opens from the
request-scoped root cache with local AES work; absent or structurally corrupt
ciphertext keeps the existing owning-ingress repair path without speculative
KMS. Thread-container creation therefore does not use the legacy all-domain
provisioning bridge or perform domain-root provisioning, delivery-route sealing,
or activation-mailbox root unwraps while holding its route transaction.
Transaction-owned authority reads remain inside that boundary. Pending-group
claim preparation now repeats the bounded candidate selection before `BEGIN`,
binds the prospective winner's id, owner, blinded line key, ciphertext, and
referenced root id, and prewarms only that decrypt root. The transaction repeats
all authority and eligibility checks, locks the winner, requires an exact match
to the prepared identity, and opens the payload with local authenticated crypto
from the request-scoped cache. Winner, ciphertext, or root drift rolls back into
the existing one-retry preparation path; provider, root, envelope, and
authentication failures never consume the row.

### Linq group line moves

`hosted_linq_group_line_move` is hosted control truth owned beside thread
routing, not member memory or runner state. It retains one reservation's
source/destination blind keys, adoption deadline and progress
receipts. Its versioned cleanup envelope contains only the source chat and two
provider-inventory-verified service numbers, authenticated to the retained
container and move id. Container deletion cascades to these rows. Otherwise
adopted/left history remains: it is both ingress tombstone and egress alias.
There is no second roster or current-route owner.

Each ingress phase reads at most five indexed route-authority candidates and
then the latest recent cancellation on the receiving line. Only authority rows
count toward the ambiguity limit; any amount of cancellation history reduces
to one replay cutoff. Both queries use privacy-key read candidates and run
serially, with one connection at a time. Preparation and locked revalidation
therefore add four bounded reads to ordinary group ingress; direct ingress
adds none. Reservations protect source traffic and affected unbound
target chats using the existing retryable-error/preparation retry boundary.
An expired adoption deadline releases the source hold, retaining unbound-target
admission protection. Cancelled rows grant no authority; the producer must
verify provider cleanup before cancelling. An add whose target is still absent
an hour after `add_started_at` is released as `add_abandoned`, because Linq
reports no terminal outcome for queued adds. Their immutable final `updated_at`
fences unbound target-line events created at or before cancellation. The latest
cancellation read is limited to the last 30 minutes, indexed by target line,
status and update time, covering Linq's entire
[retry window from event creation](https://docs.linqapp.com/channel/imessage/guides/webhooks/#delivery-guarantees).
Without a known destination chat before adoption, this conservatively consumes
old unbound events on that line; already-bound unrelated chats retain their
route. Missing, invalid or future event times cannot authorize adoption and
are consumed by a recent cancellation fence. Active-authority overflow still
fails closed. The effective cancellation cutoff is reread in the transaction
and included in the preparation fingerprint.

Silent adoption requires one reservation on the target receiving line and an
iMessage group message created at or after the reservation's `add_started_at`,
plus two complete provider rosters
with equal active human handle sets, including unknown phone/email contacts.
Source-service speech is consumed. A person's adopting event commits the move
and gets a retryable 503; redelivery finds the bound route and ordinary mailbox
deduplication admits it once. No message, template or marker announces the move.
The add-time boundary remains enforced on the adopted destination so an older
target copy cannot duplicate source work after a fresh message completes restart.
Both service numbers must be active on the destination; each chat must identify
its own line as self. Reads use a three-second timeout and a 32-handle bound.
Evidence must be at most 30 seconds old when the transaction runs. The explicit
replacement primitive in `thread-container-service.ts` locks both chats in
raw-id order, then their route locks, compares the exact source and reserved
move, and atomically replaces the route and adopts. It clears pending reaction
and participant context. Provider reads and envelope preparation stay outside
the transaction. Occupied or retired destinations fail closed; a previous
adopted overlap must reach `left` before another move can adopt. An operator
may detach an occupied destination's route only when a fresh complete roster
lists that route's own line as self and no longer active, and no move owns its
container or chat. A re-added line then reaches that chat unbound.

Web egress alone follows a retired source alias for its owning container,
before game target validation, returning the current chat and conversation
locator. Native replies/reactions and already resolved dispatches keep exact
route checks. General route reads never follow aliases. Game normalization
recognizes only the current reservation/adoption's two verified service
numbers, leaving the human audience and stored audience key unchanged.

With no move rows these consumers are inert. They must be deployed and older
Web producers drained before the first reservation/provider effect. This is
the rollback floor even with no saved schedules: rollback below it requires
disabling and draining affected ingress as well as dealing with retired saved
targets. The producer reserves before adding, confirms the complete source
roster and never sends a notice. Ops start/resume/cancel/retry_leave use the
existing access guard; GET pages opaque move/container/line references and
activity/game hints. Cleanup is verified before cancellation/departure. Leave
runs after the adoption response and is also operator-retryable; refusal keeps
adoption permanent. Start requires a quiet source with no pending work and uses
a 24-hour deadline. Pending mailbox work comes from the canonical live lane
high-water marks and consumed watermarks: system acknowledgements do not stamp
each item's `consumed_at`. Recent conversation activity still enforces the
60-second quietness window even when acknowledged; active runtime ownership and
pending deliveries also block start. No mailbox state is changed by this check.
A legacy null account projection is derived from the sealed
delivery route only after its thread identity and account-bound thread key match.
An existing non-null projection must agree. Under the source lock, start
revalidates the exact prepared row and conditionally fills a null projection in
the same transaction as reservation, after quietness and line checks. Failed
reservation rolls it back; no provider add precedes the commit. Candidate
overview pages remain indexed to projected lines; an authorized exact route
reference can also start a legacy route.
The legacy notice hash column remains nullable for rollout;
new code omits it. Drain old Web before producing null-hash reservations.

The pending-delivery veto excludes accepted runtime/webhook history after a
15-minute drain. Attempt, update and non-null acceptance times must precede
the cutoff, and all three payload fields must be absent. An empty historical
runtime dispatch fence additionally requires a trusted outbox-quiescence witness
bound to the current member-owned workspace snapshot. The existing full outbox
inventory at idle snapshot construction emits that witness only when no intent
is active or awaiting delivery confirmation; failed or untrusted inventory
clears it. Missing, stale, foreign or future snapshot evidence retains the veto.
Both fence timestamps must precede that snapshot and the drain cutoff, with no
acceptance, message, failure or receipt evidence. Age alone cannot exclude a
retryable runtime obligation. Published `game_missed` and `game_group_missed`
receipts are another historical case: their owner deliberately retains
`generation_queued` after the shared two-hour egress deadline. They cease to veto
only with that same current quiescent snapshot, expired creation time, attempt
and update times before both snapshot and drain, the exact container owner,
cleared retry, no payload ciphertext/schema, and no provider outcome or receipt.
Mailbox work must still be consumed. Other generation work, sources and saved
payloads retain the veto regardless of age.
Start locks the runtime owner through reservation, serializing with runtime
claims and checkpoints, and adds one indexed workspace metadata read when idle.
Snapshot construction reuses its existing inventory without another scan or
foreground work. Older writers cannot carry a witness onto a different snapshot;
either-side rollback fails closed. This is a read-only interpretation of history,
never a success claim or ledger rewrite. Mailbox and locked route checks still
apply, and later dispatches retain the existing move-aware route fence.

Linq participant adds are queued. A complete roster without the destination
immediately after a successful add leaves `reserved` with `add_pending`, without
confirming presence or starting cleanup. Later Ops resumes read one fresh roster;
a claimed add is never dispatched again, including after interruption. Presence
confirms the add; absence retains the existing immutable deadline and reservation.
Explicit cancellation, rejected/ambiguous provider calls, and confirmation-read
failures retain their cleanup behavior. Source fallback and expiry still disarm
adoption permanently. No polling loop, new state column, or ingress change is
required. See the [provider add contract](https://docs.linqapp.com/channel/imessage/api/resources/chats/subresources/participants/methods/add/).

Ops can explicitly `adopt` a confirmed add without waiting for a message. One
bounded Linq chat-list request filters by destination line and source participant
(maximum 100 records, 512 KiB, three seconds); an incomplete page fails closed.
Only a unique iMessage group created at or after this add claim, no later than
now, containing both service numbers and the exact human audience can qualify.
The list only selects a candidate: fresh destination and source GETs use the
same roster verifier as ingress, then the existing locked replacement writer
revalidates the reservation, deadline, route and destination ownership. Pending,
ambiguous, stale, mismatched and occupied candidates preserve the source route.
No message is fabricated or sent. Linq may not expose the destination before its
first message; that case remains pending and ordinary ingress can still adopt.
The operation adds at most four sequential bounded provider reads outside the
transaction and no foreground-path work. Source departure uses existing cleanup.
Candidate overview also resolves legacy null account projections from sealed
routes, at most 50 sequential opens per page; cursor advancement uses the raw
page, even when legacy routes belong to another line. It does not rewrite routes.
Rows with no sealed delivery route are returned separately as opaque
`unresolvedCandidates` with `delivery_route_missing`; a null account projection
does not identify their source line. They cannot authorize a move and do not
prevent the same bounded page from listing usable routes. The cursor still
advances over the raw page, including unresolved rows.

Cancellation claims `remove_started_at` once under the source-chat lock before
dispatch and records `remove_accepted_at` only after a successful provider
return. Replays reconcile roster absence; they never repeat removal. Until
acceptance and a complete absence read settle cleanup, the row stays reserved,
keeping both source and target unavailable for reuse. A missing acceptance
receipt (including an interrupted or ambiguous call) retains the reservation
even on absence; it requires separate operator investigation, not an automatic
claim reset. The forward silent-producer migration adds nullable progress
columns without new statuses. The existing no-moves-until-all-Web-converges
rollout gate remains required: older consumers lack these replay boundaries.

A source message older than 60 seconds atomically expires adoption before
normal admission. The row stays reserved for verified cleanup;
resume never renews it. This conservative boundary avoids a heuristic duplicate
match but requires cancel/restart instead of later adoption in that reservation.

A private accepted text turn may arm one expiring
`HostedPendingGroupSetup` for a person member's current managed Linq line. The
row is only a one-use transfer envelope: it stores the owner, blinded line key,
timestamps, and one encrypted strict-version payload containing optional sparse
existing assistant-style fields and bounded explicit room-context Markdown. It
stores no plaintext setup, chat id, roster, provider actor, message, contact
label, or participant handle. Before the transaction for the first inbound on
an unbound Linq group, Web performs one bounded current-chat read and resolves
at most 32 active non-Murph roster handles to member ids. Across provisional
ownership planning, live `read_chat_participants`, and participant-lease
reconciliation, each cap-32 roster resolution performs at most one ID-only
phone blind-index read and one ID-only verified-email blind-index read. The
live activation projection adds at most two ID-only metadata reads (the
activation mailbox fact and complete active crypto-domain envelopes) and zero
private-field decrypt or KMS work. Live roster work therefore composes to at
most two identity reads, two activation reads, and one lease statement;
first-message roster planning reuses its provider handles but revalidates their
current member bindings at the participant-lease authority boundary, composing
to at most four identity reads and one lease statement. On the signed live route,
complete-roster lease reconciliation is one parameterized PostgreSQL statement
only after route revalidation and a completed current-provider roster read.
Pending-setup admission then uses one candidate projection plus canonical set
reads for runtime access, active managed lines, narrow home-line routing, and
all bounded recovery attempts. Only candidates that already pass access,
managed-line, and exact routing eligibility have private home-line ciphertext
opened, and only the selected payload root is prepared. Inside the existing
route transaction, Web repeats the complete candidate set and sender precedence,
locks the exact winner, and revalidates current access, incoming and original
managed lines, routing and setup ciphertext/root identity, and replacement-line
recovery authority. A lone roster-matched intent wins; if several match, only
the current sender's own intent breaks the tie. Otherwise the canonical
first-active-sender fallback continues when the provider roster read completed.
A changed selection or prepared identity fails closed through the single fresh
preparation retry. Replacement-line recovery pins its candidate id across that
retry so a refreshed roster cannot silently transfer ownership.
An unavailable roster leaves recovery-backed ownership indeterminate and
returns a typed retry before route creation; a completed empty or oversized
roster cannot match another member's setup but may retain the active-sender
fallback. After the request-local existing-route and roster preflight, explicit
suspension or health-data-consent withdrawal prevents route creation and setup
outreach. Other sender inactivity or unresolved sender identity disqualifies
only the fallback; it does not veto a distinct active roster-matched owner. Only
after the prepared-route boundary returns no route may an unknown or inactive
non-withdrawn sender receive the existing group-setup handoff. When first-contact
admission enforcement is enabled, an unknown sender must pass that gate before
setup outreach. The setup must cover the provider event time and remain unexpired
at processing
time. The selected row stays locked through
`ensureHostedThreadContainerRouteTx`, which remains the only route and
`ownerMemberId` owner, and is deleted only when that transaction creates the
route. That same transaction materializes the routed chat's ordinary unnamed
`HostedGroup` and route-owner `HostedGroupMember` through the canonical
group-store primitive before it appends the activation wake. It creates no
vault share, join code, requested health or email scope, or roster-participant
membership. The ordinary owner membership also participates in existing
membership-gated group effects such as outbound calls and physical notes;
their exact accepted-message, activation, usage, explicit-request, and final
pre-provider checks remain the effect boundary. Failure rolls back the route
and group state together. Later
owner-authorized naming, join-link, and sharing changes retain their existing
active-access gate and state owner. Only a newly created
route applies sparse style through the synthetic
member's existing preference owner and carries explicit room context on the
existing activation wake to initialize the fixed group-room-model page exactly
once before conversation work. Existing-route convergence and transaction
rollback leave the envelope unchanged without compensation; a concurrent loser
re-reads the canonical route and appends its distinct message there. Only
successfully authenticated plaintext that is malformed JSON or fails the strict
supported schema is consumed as unavailable optional setup; secure-box parse,
envelope/root lookup, KMS/provider, authentication, and missing-preparation
failures roll back and preserve the row. Once that exact terminal invalid
payload is deleted, the same event may use an already-proven fallback owner or
continue the ordinary setup handoff; races, changed authority, and transient
preparation failures remain route-free. Expiry is query-time authority, and
member deletion removes the intent by foreign-key cascade. Provider add-actor
fields are not ownership authority. For a hard-blocked-line recovery, the
existing delivery attempt is the retry owner: transport must durably record its
provider-accepted milestone before reporting recovery success, and an exact
uncorrelated attempt makes replacement-line admission retry rather than fall
through to first-speaker ownership. That exact pinned recovery alone bypasses
the generic pre-provider claim lease: it replays immediately with the same
provider idempotency key, compares and advances the row's existing `updatedAt`
version, and preserves the original `attemptedAt` as the proof that recovery
preceded the replacement-line event. An uncorrelated recovery provider error
surfaces without locally settling this shared row; accepted correlation or
provider-correlated terminal evidence remains the only settlement authority.

For usage-credit Checkout, one `created` purchase row persists before Stripe
I/O and, together with the single purchase-status lifecycle and stable
purchase-derived idempotency key, permits identical creation retries for a
derived 30-minute window, and fences ambiguity through its frozen 90-minute
expiry. Current-policy personal, Family, and group funding may bind one
unconfirmed saved-card PaymentIntent to that row before confirmation. Direct
saved-card intents omit `setup_future_usage` because the card is already saved;
confirmation uses `off_session: true`. Checkout retains its card-saving setup.
The payer-row lock is the linearization boundary: it rechecks active payer and
still-created purchase state. Personal and Family attempts also revalidate the
selected exact billing Customer and Subscription together with canonical status, suspension state,
and last accepted Stripe-event time; a deletion, authority change, or terminal
transition that wins first cancels the unbound intent without confirmation.
Ambiguous confirmation remains
recoverable only through that exact encrypted reference; a definitive failure
must be verified canceled before the purchase can return to `created` and open
Checkout. The existing payer-owned cancel path also resolves a sessionless
direct attempt, while fulfilled sessionless purchases detach by clearing
encrypted payer references and retaining lookup evidence for later
refund/dispute reconciliation. The database constraint for that detached
fulfilled shape requires paid, terminal, reconciled, PaymentIntent, and Charge
proof but deliberately does not require a Checkout Session; the sibling
constraint still requires every payer-encrypted Stripe value to be cleared.
Checkout-entered cards are saved only for later explicit group contributions.
The financial movements described above use only signed
`refund_adjustment` and `dispute_adjustment` ledger entries; there are no
separate reversal or restoration kinds. Personal, hosted-group, and
Family-member funding use the same purchase lifecycle. Group funding resolves
the existing opaque join
code to the group's synthetic `HostedMember`, which remains the beneficiary;
it adds no group wallet, usage account, or separate funding code. The
authenticated contributor remains the payer. Family funding authorizes the
owner, active group billing, and selected active unsuspended direct member at
new-purchase creation, then freezes the Family group and member selectors in
the return scope. Exact request-key replay and Stripe reconciliation continue
against that frozen purchase even if membership later changes; a fresh request
must pass current Family authority again. Family funding adds no wallet,
ledger, or webhook branch. A deleted payer can detach only
from a terminal cross-owner purchase after the existing reconciliation-version
fence advances and encrypted provider references are cleared. That advance
makes payer-era preparation retry against the detached row, while retained
blind lookup keys keep later refund and dispute reconciliation possible.
Beneficiary deletion still removes its credit and purchase history in ownership
order.

Better Auth owns primary login and renewable sessions through
`apps/web/src/lib/better-auth`. Its closed adapter stores member-bound users,
accounts and sessions plus independently encrypted pre-member verification and
rate-limit records in `HostedAuthRecord`. Blind selectors only route reads; the
full authenticated record guards authority, including partial/count, transaction
and bulk operations. Canonical contact writers compose with OTP consumption and
session creation in one database-only transaction. Wrong codes commit attempt
budgets; failures after proof roll back all writes. External delivery and crypto
preparation precede locks.

Browser cookies and prefixed native bearers select that same session owner.
Transports reject mixed cookie/bearer authority. Invalid or revoked credentials
never fall back; old browser cookies are anonymous and old native JWTs receive
an upgrade response. Protected commits compare authenticated session snapshots
under member and session locks. Signup, consent, billing and admission retain
their existing owners. Active native admission does not prepare signup or issue
an unused invite. The transition releases, installed-client qualification and
schema-contraction gates belong to `docs/hosted-auth-migration.md`.

The first-party Web login panel is shared by the main dialog and invite entry.
Confirmed login commits before retryable product completion; consent and billing
retain their existing owners. An hourly visible-tab check uses the fixed session
renewal route. A successful login invalidates the previous browser-vault cache
at response headers; an unreadable successful response reloads the document.
Account contact
controls share one implementation between dashboard Settings and the independent
`/settings/accounts` page, so unfinished signups and native browser handoffs do
not enter a paid-access redirect loop. Native return links are fixed, contain no
credential or member identity, and confer no admission authority.

Credential changes bind approval to the method, operation, old/new identity,
canonical member and current browser session. New contact proof, canonical and
encrypted login records, challenge consumption and channel wake commit together.
Adding a method preserves sessions; replacement/removal preserves only the
authorizing first-party browser and revokes other sessions. The existing last-method and cross-member ownership guards
remain authoritative.

Approval passkeys live with the sensitive-action owner. One encrypted aggregate
per canonical member holds at most eight WebAuthn credentials; the existing
member crypto owner binds its confidentiality and integrity. Browser options
and cryptographic verification use the complete action challenge, required user
verification, and canonical RP/origin. Enrollment reuses the existing one-use
challenge rather than creating a second session or permit lifecycle. Provider
verification and crypto preparation precede the short database transaction;
member and current-session locks plus an exact-ciphertext comparison fence
stale proof. The counter update and approved mutation share the challenge's
transaction. There is no wallet fallback. Removing the old verifier requires
prior protected-account qualification, including retained passkey/recovery access,
as specified in `docs/hosted-auth-migration.md`.

`sensitive-actions/initial-passkey-enrollment.ts` admits a missing approval
aggregate or a readable RSA-only aggregate with no saved recovery key. Both
require fresh phone or Telegram proof with a canonical verified login.
`better-auth/bound-reauthentication.ts` reuses the encrypted login/canonical
owners and existing OTP/Telegram issuers for same-member inline reauthentication;
it has no contact discovery, import or linking branch. A separate one-use
registration challenge binds the member/session/proof and exact canonical
generation. The session-limit owner prepares at most twenty authenticated rows
outside locks and rejects changed snapshots inside provider-disabled commits.
Registration writes the first credential, consumes the challenge and fences
other sessions atomically; it never grants primary login or approves the action.
The shared enrollment/approval hooks then obtain a fresh exact-action challenge
and native assertion. A saved recovery key gates RSA-only replacement through
independent recovery. Unreadable state stays closed.
The migration and Security owners define the explicit reduction in assurance and
require reconciled usable primary login before provider retirement.

The same approval aggregate holds one optional encrypted digest for a saved
recovery key. A current Murph passkey authorizes generation; fresh first-party
primary proof plus the previously saved random key authorizes replacement.
Recovery reuses the one-use challenge, atomically replaces all approval
credentials, consumes the key and revokes other sessions through the existing
auth owners. It creates no login session, contact claim, separate ledger or
operator override. Accounts with existing Murph approval credentials cannot bootstrap saved-key
recovery from primary login alone. The rollout owner defines unresolved-factor retirement
gates and the additive nullable-column deployment order.

Hosted browser wearable OAuth is a same-browser, same-member, same-host
boundary. Start issues one short-lived, host-only callback proof bound to the
provider, OAuth state, member, and app-session generation. The provider callback
GET requires that proof and active session, passes the session member as
`expectedOwnerId`, completes the connection in shared ingress, and redirects
straight back into the app with no interstitial confirmation. A callback
delivered without its initiating-browser proof consumes only the OAuth state
and returns to Connect, so its transferable provider URL cannot be relayed
later. This proof adds no durable state owner and never crosses hosts.

The Murph app starts the same connection with its member bearer credential and
never loads Murph's website to do it. The provider returns to a fixed bridge
(`/api/device-sync/companion/connect-return/{ios|ios-dev}`) that reads no
session or state, writes nothing, and only redirects the provider's short query
to the app's own URL scheme. Junction keeps no return-URL allowlist, so the
closed choice in shared ingress is the guard: a start names `ios` or `ios-dev`
and ingress maps the name to a path under the public base; no caller-supplied
URL reaches the provider, and only link flows may return to the app. Start
returns a completion proof from the same authenticator under its own signing
domain and token prefix, bound to the provider, OAuth state, member and app
session. The app holds it in memory and posts it with the returned query to
`connect-sources/complete`, which checks bearer and proof before the state is
read, consumed or discarded, then runs the same shared-ingress callback with
the member as `expectedOwnerId`. A failed proof changes nothing. A browser
cookie proof cannot finish an app-started state, nor an app proof a
browser-started one. The bridge URL alone finishes nothing.

Before constructing shared ingress or starting provider authorization, Web
rejects a callback hostname that differs from the authenticated start request.
Hosted Web build validation applies the runtime precedence to both explicit
`DEVICE_SYNC_PUBLIC_BASE_URL` and its derived hosted-public-origin fallback.
Cloudflare preview and production preflight verify explicit callback overrides;
they do not claim to derive an unset Web-owned callback base. The `__Host-`
app-session and callback-proof cookies remain host-only; do not add a Domain
cookie or cross-host handoff.

A member can disconnect a wearable account from their private chat. The signed
callback uses the member's exact account ID from `list_accounts` and the same
owner-scoped disconnect operation as Settings.

Junction's existing setup phase is the account data-admission boundary. A new
account in `pending_link` or `link_returned` cannot accept ordinary webhook side
effects, persist dirty work, wake or schedule the runtime, execute queued
provider jobs, or promote itself through sync success. Hosted Web may recover a
missing browser callback only after an authenticated, source-attributed webhook
owns its trace and a live Junction provider-list read returns only the literal
status `connected` for the exact prepared source. The webhook is a trigger, not
proof by itself. The runtime
rechecks consent, shared-app binding, connection and credential epochs, source
epoch, and disconnect fences. It then commits `source_confirmed`, source
admission, the callback-equivalent source-scoped initial jobs, a mandatory
mailbox handoff, dirty state, and trace completion in one locked transaction.
The initial handoff is committed even when the connection is already dirty. A
failed or ambiguous provider read leaves setup pending and retryable. That
retry lifetime is bounded by the current persisted setup lifecycle at each
delivery attempt. The authenticated prepared receipt remains frozen for
provider event semantics, freshness, dirty state, signals, and receipt
timestamps; it is neither setup-epoch identity nor retry-lifetime authority.
The trace claim's one processing-attempt instant is used at shared ingress and
both hosted database-lock rechecks. An expired pending setup completes only the
existing trace before provider I/O and terminates transport handling without
source admission, freshness, dirty, signal, mailbox, wake, job,
canonical-health, or setup-state effects. After pending-setup classification,
both hosted lock owners use the frozen receipt only as established-event
ordering evidence: when the current `connectedAt` is later, they complete the
trace before provider I/O or source/dirty admission so prior-connection work
cannot inherit replacement authority. After an account reaches
`source_confirmed`, adding or retrying another Junction-backed source preserves
that account and its established siblings. The target `DeviceConnectionSource`
stays `disconnected` and its webhook and pull work remain inert until callback
completion or the same provider-verified hosted admission reaches the runtime
owner. Shared ingress chooses one closed account write policy for every
persistence request:
`replace` for an account reconnect or `preserve_established` for a
source-scoped addition. Hosted Prisma and local SQLite apply the same shared
established-account predicate inside their persistence transactions; neither
adapter may drop or reinterpret that decision. The runtime hook is the sole
source-admission owner: hosted mode commits the source, signal, and mailbox work
in one transaction, while local mode commits the source and initial jobs in one
SQLite transaction. Shared ingress never writes source admission after the
hook. Junction polling lists every upstream source only to resolve provenance:
before projection and every durable summary or timeseries import it rereads the
live source rows, skips projection mutation for a disconnected source, and
removes that source's records from the import. While any source admission is
pending, a record whose source reference cannot be resolved fails closed;
absence of a row for an explicit source remains the legacy admission rule.
An explicit disconnect fence, a newer still-pending source start, or a newer
connection epoch wins the locked recheck, fails the stale callback or webhook
recovery, and leaves the target disconnected. If independently valid Link
states both complete, every completion after source admission advances the
existing lifecycle epoch and reopens only that source's schedule-time history
coverage; Junction exposes no durable registration generation that could safely
restore an earlier external completion. Retry cleanup deregisters only the
target source; whole-account revoke remains the explicit connection-wide
disconnect path. Ambiguous target cleanup blocks the new link and remains
retryable. The hosted Connect surface uses that same split for
removal: an ordinary Junction source card targets the child source route and
calls provider-specific revoke without changing the parent connection,
credentials, or sibling rows. The existing connection-source row carries a
two-phase disconnect fence so callbacks and hosted-runtime projections captured
before removal cannot restore the source. A failed provider revoke restores the
captured source lifecycle and remains retryable; a fresh explicit connect clears
the completed fence before opening the new provider link. That pending-source
epoch is carried as an exact proof through provider Link creation and checked
again before OAuth state is persisted or the URL is returned; a newer
disconnect therefore makes an already-created Link unreachable instead of
publishing stale authorization. Historical-export
reset remains the deliberate connection-wide exception and keeps its broader
confirmation copy. If an already-open Junction Link completes after removal,
the rejected callback advances that same source operation and deregisters only
the obsolete provider authorization, including while the initiating Disconnect
or source-start cleanup is still in provider I/O. The initiating operation
follows the newer exact-source claim before it can report success; a new Link
cannot start while that cleanup is in progress. Repeating Disconnect also
rechecks provider state instead of treating the local fence as proof of remote
revocation.

Native companion work uses the same source row. Source-attributed Apple Health
metadata and WHOOP overnight summaries are admitted only when the exact source
is absent for first use or connected without a disconnect fence, and the hosted
runtime rereads that durable source immediately before canonical import; a
queued job never treats its cached account snapshot as current authorization.
An explicit companion SDK connect touches only the calling platform's own
source: Apple Health for iOS, Health Connect for Android. It captures the exact
source epoch before token mint and opens a pending epoch only if that proof is
still current after mint; an older Connect therefore cannot clear a newer
Disconnect. A source that is already connected without a disconnect fence keeps
its epoch, so signing a phone back in neither closes it nor re-reads its
history; disconnecting the source and connecting again does. While a pending
epoch is open, runtime work a webhook already accepted for that source retries
on the ordinary bounded job budget and imports once the source is re-admitted;
work for a fenced source is dropped. An
authenticated source-attributed Junction event can trigger reconciliation of a
prepared native or Link source against Junction's live provider list. Only the
live provider read can mark it connected without inventing a timestamp. If the
source or parent was disconnected, the same event performs target-only cleanup
instead. Receipt time and health-record occurrence time are never synthesized
as registration proof, and source admission runs only after the webhook attempt
owns its dedupe trace. Passive SDK resume, omitted
intent, stale events, background uploads, and queued runtime work cannot clear
or bypass a completed source disconnect. Companion WHOOP summaries retain the
`whoop` health-data provenance while authorization is derived from the
disconnectable Junction `whoop_v2` source row.

The companion first-party bearer rule above is the default, with one authenticated
extension bridge: `POST /api/device-sync/companion/imessage-mini-app/enrollment`
uses a verified first-party native session to mint a random renewable lifecycle
bearer and one deterministically related 24-hour action bearer. Enrollment fully
validates its bounded body before identity or authority reads, then takes the
existing hosted-member and active-sponsorship locks and re-checks active access
plus launch consent before atomically rotating both domain-separated hashes in
one deterministic Messages-owned session row for that member. Repeated
enrollment invalidates the prior lifecycle, clears revocation state, and remains
bounded without touching ordinary device-agent rows. The extension can later
call the closed renewal route directly, without the primary session or containing app
running. Renewal resolves the lifecycle hash, locks the same member and
sponsorship rows, proves that lifecycle still owns the stored action generation,
re-checks active access plus historical launch consent, and rotates an expired
action in the same database-only transaction. Concurrent renewal converges on
one deterministic replacement. Expiry lookup leaves a renewable row active;
explicit revocation accepts either exact current bearer and compare-and-sets the
stable row plus current generation, so stale, replaced, and rollback-written
generations cannot revoke their replacement. Account deletion takes the same
member lock:
deletion-first enrollment fails closed, while enrollment-first deletion removes
the committed session. Only the credentials' Messages-domain-separated lookup
hashes enter the existing short-lived session store, so a rollback to the
historical unscoped device-agent hash reader cannot resolve it; current
device-agent authority also rejects their `hbds_imessage_` prefixes. Every
member action and renewal re-checks active access plus historical launch
consent. Exact self-revocation remains available after access or consent is
lost. The containing app may share only this derived credential pair through an
explicitly addressed Keychain group; primary session tokens remain host-private and never
enter the extension or capability-less message URL.

The Messages bridge submits one generic, versioned `MemberActionRequestV1`
envelope whose `action` is a closed discriminated union. The first action family,
`workout.live.apply`, contains only bounded workout snapshot preconditions and
typed exercise/set mutations; it is not an arbitrary path, patch, database, or
tool-call surface. At the existing response-card attachment boundary, runtime
re-reads the exact canonical workout and may add one trusted typed editor
projection to an active V6 card. V6 carries that projection inline with one
opaque SHA-256 workout-revision binding derived from the canonical workout
identity and its last applied member-action marker. It contains neither value
and grants no authority, but preserves exact nullable prior fields while letting
the workout owner prove under its existing lock that an old card still names
the exact unfinished workout and predates no direct action. Note-shaped results
enter the editor only when the exact canonical note
fits the visible card result; longer hidden notes cannot enter persisted or
provider payloads and leave the card V4/read-only. Every other completed set
must fit exactly one complete note, reps, or weight/reps family; duration,
distance, RPE, bodyweight, assistance, added-load, and mixed results preserve
the original V4 actual. Unsupported exercise modes remain V4 before their first
result as well. A failed read, presentation mismatch, completed workout, or V6
envelope that exceeds the URL ceiling stays V4/read-only instead of guessing.
Web authenticates and validates the request, locks and
re-checks member access and consent, then appends one encrypted
`member.action.requested:<actionId>` item to the existing system mailbox before
signaling the existing Temporal runtime. Runtime dispatches the action directly
to the canonical vault use case without starting an assistant turn. When a
conversation reply already owns the foreground pass, the existing scheduler
finishes that reply first and then selects at most one due
`member.action.requested` item before another provider pass or unrelated system
work. A validated terminal `member.action.completed` receipt advances the import
watermark. When restoring a saved queue, the runtime validates historical
completion receipts and drops those with no outstanding checkpoint callback.
The workout owner resolves an exact persisted action-id replay first, then
derives exactly one unfinished record from the opaque revision binding, locks that canonical
workout id, revalidates the binding and authority-free visible shape, applies
the complete batch in one canonical write, converges exact retries, and rejects
stale or ambiguous state. No global active or focused workout owns targeting.
For model-free system-mailbox actions, runtime refreshes Browser Vault after the
canonical checkpoint, publishes its exact checkpointed outcome, then offers the
vault-share projection while retaining the recording item until cleanup. A
transient refresh failure retains that item and its retry wake for up to three
attempts; conflicting or permanently oversized publication terminates without
retry. The scoped client reads that action-id-keyed receipt and reports success
only for an
applied or already-converged result. A future data
editor extends the closed action union and delegates to its
existing domain owner; it reuses this auth, idempotency, mailbox, and wake path
instead of adding another queue, state store, or generic mutation engine.

The closed `measurement.add` V1 action admits `estimated-vo2-max` values from
10 through 90, `body-height` from 50 through 272 cm and `body-weight` from 20
through 350 kg, including decimals.
One per-metric range table validates both the action and native request.
Runtime writes a manual measurement with the
catalog unit, envelope `requestedAt` as `occurredAt`, and an event id derived
from the action id. Its opt-in keep-existing measurement write holds the existing
canonical lock and returns without a revision or audit write when the id already
exists, including a corrected record or tombstone. Ordinary same-id measurement
upserts retain their existing behavior. Created actions report `applied`; kept
actions report `unchanged`. Neither outcome proves replica publication.

About you reads `heightCm` and `weightKg` from the existing companion Numbers
response. `readCompanionBody` uses `metricsIndex`'s canonical `body-height` and
`body-weight` selections, so latest-valid source precedence and unit
normalization stay at the metric owner. Each is null only without a usable
selection: a saved height or weight stands until a newer one replaces it,
however old. Generation 19 replicas therefore select `body-height` and
`body-weight` from every point, past the 365-day lookback that still bounds
their metric rows and every other metric's selection; the bump rebuilds older
replicas on their next freshness check. No extra bucket, profile field,
projection generation or endpoint is added. The Numbers read retains native
session and health-authority checks before and after loading private data.

Height and weight introduce no persisted fields. The existing measurement's metric,
value, unit, source, title and occurrence time are private health content in
the canonical vault; the hosted checkpoint and browser replica seal them.
The queued action payload is encrypted member-action content. The opaque
action/event identity and terminal status remain operational metadata, not
health values or lookup keys derived from them. `heightCm` and `weightKg` are
owner-only, no-store response fields, never profile columns or friend-sharing
fields.

Ship this decoder, canonical writer and runtime handler before enabling the
companion measurement producer. Deploy and verify the Worker and runner first,
including replacement of warm older bundles; deploy Web second and the native
app last. Once a producer can enqueue `measurement.add`, both the decoder and
handler are the rollback floor until all producers and retained requests drain.
There is no measurement generation gate or feature flag.
The same consumer-first order applies to enabling `body-height`: deploy its
contracts decoder in Worker and runner (including warm bundle replacement)
before Web can enqueue it, then ship the app. Old VO2 requests and manual
measurement records retain their shapes; older apps ignore the additive
Numbers field. Retain height-capable consumers while height requests remain.
`body-weight` follows the same order: Worker and runner first, then Web, then
the app that sends it. Retain weight-capable consumers while weight requests
remain.

Production companion auth diagnostics remain hidden until `MURPH_COMPANION_AUTH_DIAGNOSTICS_ENABLED=1`; operators must install the exact-path Vercel WAF fixed-window limit before enabling that route in production.
The authenticated companion overnight PRV ingress is one strict derived-data
lane. After one explicit in-app enrollment, the iPhone keeps one continuous
WHOOP 5/MG BLE pulse-interval subscription and automatically evaluates a fixed
`00:00–08:00` local civil-time window. The schedule freezes the timezone rules
for that night, so a later timezone change cannot retarget an in-progress or
retained result. A fully traversed occurrence is bounded to 84...108
five-minute windows: typically 84, 96, or 108 for one-hour DST transitions and
ordinary dates, with intermediate counts such as 90 or 102 for half-hour
transitions. The phone reduces the stream into non-overlapping five-minute
windows and uses method
`prv-rmssd-5m-mean-scheduled-0000-0800-local-v1`. It sends the sole
`murph.companion.overnight-prv-rmssd.v1` envelope with exactly `schema`,
`methodVersion`, `nightDate`, `rmssdMs`, `completedWindowCount`, and
`acceptedWindowCount`. At least 48 windows must be accepted and at least half
of the completed windows must qualify; completed windows must remain within
the schedule-derived 84...108 bound.
Per-window accepted duration is phone algorithm policy, not another server
field or reconstruction.

The companion owns capture timing; no backend scheduler starts or stops a
night. To survive ordinary process loss without retaining raw telemetry, it may
atomically persist one schema-versioned, OS-protected scalar checkpoint for the
current scheduled night and an outbox of at most three already-derived strict
six-field envelopes. The checkpoint contains only the frozen schedule/night
identity, completed/accepted counts, accepted-RMSSD sum, and next window
position. The exact app-scoped CoreBluetooth peripheral UUID may persist beside
that checkpoint solely to restore the enrolled band; it never uploads or enters
logs. An incomplete five-minute window is discarded after a process gap. Raw
BLE packets, R-R intervals, packet timestamps, heart-rate samples, per-window
results, WHOOP account identity, and any other band identifier are never
persisted or uploaded; exact capture timestamps, duration, timezone details,
and coverage milliseconds are never uploaded or logged.

The local Connect WHOOP control enrolls only the CoreBluetooth band; it does not
send hosted `connectionIntent: "connect"` and cannot establish or reactivate a
Junction lane. A known same-member SDK repair sends `resume`. A fresh or
unproven installation omits intent and lets durable server state decide:
exactly one established Junction row resumes, zero provider rows may establish
the first lane, and terminal or ambiguous state rejects without mutation. Only
a future visible hosted-health/Junction Reconnect action may send `connect`.
Data ingress and retry-outbox drain carry no connection lifecycle authority.
Local band disconnect or sign-out disables BLE resume and clears the local
enrollment, checkpoint, peripheral UUID, and unsent outbox after band cleanup;
it does not silently mutate hosted connection state. iOS cannot resume the BLE
app after the member force-quits it, so one continually postponed local watchdog
notification tells the member to reopen Murph if stream callbacks stop; normal
backgrounding or locking the phone does not require a nightly action.

Web reuses the existing authenticated, consent-gated device-sync path and one
active member-owned Junction connection; data ingress never establishes or
reactivates a connection. It stages one compact encrypted
`companion_hrv_rmssd` dirty payload and wakes the existing hosted runtime. The
first accepted strict envelope owns `(connection, nightDate)` for 30 days;
exact retries are no-ops before first-admission freshness and connection gates,
while changed content conflicts. Web-owned Postgres retains only the bound
connection/member, a hashed receipt id, strict-envelope hash, and creation time.
Receipts are excluded from hosted workspace snapshots, lazily expire through
the indexed owner/connection/time path, and are capped at 64 per connection.
An expired admission must pass the current gates again.

The SHA-256 admission identity is verified across encrypted staging, the same
local retry row, Junction normalization, and canonical import. The hosted
payload remains the durable retry authority until canonical success; yield,
lease expiry, retryable failure, cold restore, or later disconnect does not
acknowledge or replace it. Only canonical success or the exact structurally
invalid terminal result acknowledges it. Runtime hydration continues to bind
the opaque hosted connection id to one local account before mutable provider
identity, with the existing fail-closed legacy consolidation rules.

The receipt's operational cardinality is connection plus `nightDate`; canonical
cardinality is independently vault plus source (`whoop`) plus `nightDate`.
Import writes one immutable summary-grain
`whoop-ble-overnight-prv-rmssd` observation for that
canonical identity, using a synthetic 12:00Z `occurredAt` derived solely from
`nightDate`, omitting event `timeZone`, and never reconstructing capture time.
The value is a beta wellness pulse-rate-variability estimate, not clinical ECG
HRV, WHOOP's proprietary overnight HRV, or WHOOP Recovery. It has no generic
`hrv` or biomarker alias. Apple HealthKit SDNN remains `hrv-sdnn`; the existing
provider resolver continues to emit at most one selected daily `hrv-rmssd`
point across WHOOP Recovery, Oura, and other provider evidence. The beta
companion series does not enter or alter that resolver.

Deployment is runtime/Cloudflare first with immediate container rollout,
runner-bundle fingerprint proof, and a compact import smoke; web is second and
iOS distribution last. Before the automatic client ships, web must implement
known-member `resume`, fresh-install omitted-intent inference, and future
explicit `connect` authority. The direct-BLE control sends no hosted lifecycle
intent. Separately, known same-member passive SDK repair uses `resume`, while a
fresh or unproven install omits intent so the server resumes exactly one
established row, establishes only when zero provider rows exist, and rejects
terminal or ambiguous state. Only a future visible hosted-health/Junction
Reconnect action may send `connect` and create or reactivate the lane; omission
can never reverse an explicit disconnect.
Before iOS distribution, a signed physical iPhone must complete a continuous
subscription and overnight WHOOP 5/MG capture-to-query test, including
background, disconnect/reconnect, force-quit watchdog, DST, and timezone-change
cases. Network/log inspection must prove the forbidden raw data is absent, and
paired-ECG validation must support the beta method. Once an iOS client can emit
the scheduled method, runtime and web support for it are the rollback floor.
Roll back in reverse order: stop iOS distribution, remove web acceptance only
after staged work drains, then remove runtime support.

Hosted R2 has one canonical production bucket in ENAM and one isolated preview
bucket. Worker reads and writes, direct-upload presigns, lifecycle automation,
snapshot restore, and account deletion use only that environment-specific
canonical bucket. Account deletion synchronously deletes and proves stable
emptiness in the canonical bucket before it can delete Durable Object state or
report completion. Deploy preflight requires both canonical buckets to report
ENAM Standard. The runtime has no source-region fallback, dual write, migration
phase, storage-specific admission gate, or binding to the retired OC region.

Provider webhooks may use Cloudflare Queue as encrypted, non-canonical burst
transport. Web verifies provider proof once and freezes the versioned parsed
event before any Postgres access; raw provider signature headers and payload
bytes do not enter Queue state. One Queue consumer returns size-bounded
subbatches of those prepared events to the existing Web ingress, which admits
entries serially without rerunning the provider verifier. Postgres remains the
sole trace, consent, connection-lifecycle, dirty-state, mailbox, and device-sync
control owner. This Queue transport is separate from hosted runtime wake
execution and is never a second device-sync authority. Dequeue revalidates
current provider registration, connection epoch/status, consent, source
lifecycle, and provider-application authority before delayed provider access.
Apple Health registration observation uses two passes through that existing
admission owner: the first returns an ephemeral exact connection, source, and
stored-account proof; provider access runs with no database transaction open;
the second revalidates that proof and atomically commits source activation,
callback-equivalent source-scoped initial work, its mandatory mailbox handoff,
receipt state, dirty work, signal effects, and trace completion. Established
sources bypass this recovery preparation and provider read.
Revoked consent, removed provider registration, a private-application rebind,
or a superseded connection/source epoch terminally completes only the trace.
An unresolved canonical read, credential change across provider access, or
provider registration not yet active stays retryable. Every emitted prepared-event
schema decoder remains readable until all main-Queue and DLQ retention plus
redrive exposure to that schema is proven drained, matching the decrypt-only
transport-key retirement floor.
An independent Cloudflare Durable Object samples only main-Queue and DLQ
metrics every five minutes. Its SQLite state owns the monitor run lease,
incident and alert sequence, immutable pending page, attempt pacing, and latest
typed observation. It never reads or persists webhook messages. DLQ backlog,
15-minute main-Queue age, and repeated metrics unavailability therefore reach
the existing dual-phone operator alert boundary without consulting Postgres or
opening a database connection.

12. The hosted `apps/cloudflare` execution plane accepts ensure-processing requests over its narrow internal HTTP surface — callback-signed from the Temporal orchestrator, or Vercel OIDC-authenticated from web ingress as best-effort direct latency hints for Linq and Assistant Ask request/completion mailbox appends whose trigger is recorded in orchestration latency diagnostics as `triggeredByWebDirect` derived from the authorizing credential — plus Vercel OIDC-authenticated browser-vault session, deletion, and user-status requests, with one additional signed deploy-smoke route for managed-container release verification. The ensure-processing adapter starts, wakes, or accepts pending processing for the exact active write-fenced runtime and returns after that intent is accepted rather than after runtime idle; Cloudflare alarms remain write-fence alarm cleanup rather than semantic schedulers. Browser-vault refresh is hosted runtime work represented by web-owned system-mailbox rows and orchestrated by Temporal, not a separate worker path. Pristine sequence-contiguous legacy Browser Vault refresh controls may collapse inside the runtime mailbox to their final row as one idempotent intent; Postgres rows remain authoritative, and a gap, interleaved system kind, prior attempt, retry, or preemption fences the collapse while handled-through remains immediately before the representative until completion. There is no Cloudflare Queue wake executor or fallback; duplicate delivery safety belongs to mailbox event-id dedupe, Temporal signal coalescing, exact Assistant Ask request/completion identity, idempotent continuation delivery, and Linq delivery-time `consumedAt` stamps. The direct Durable Object methods restore ephemeral local execution context from encrypted hosted workspace snapshots, inject a method-based hosted runtime platform into `packages/assistant-runtime`, and keep deployment topology app-local. Hosted is a thin containerized runner over the same local runtime input spine: it restores the workspace, stages mailbox conversation rows as assistant input, runs the local scanner/active-turn machinery, imports a bounded same-wake mailbox batch during initial selection or the required pre-scan refresh, freezes that batch before provider start while leaving later rows pending, imports late active-turn mailbox rows through an invocation-local foreground loop, steers same-conversation input into the live Codex turn when one exists, journals accepted input, services projected wakes of every reason through the existing timer before the idle floor or retained-work deadline, without publishing a snapshot, and keeps the invocation dirty until the runtime-owned idle-floor—or last-chance shutdown—`idle_shutdown` checkpoint publishes the updated workspace. Mailbox payload decrypt is a narrow Worker-owned runtime write-fence capability: the container calls a mailbox decode hook through the normal `web-control.worker` virtual host, Cloudflare Container outbound interception dispatches it inside the Worker, the Worker verifies the runtime write fence and returns only a parsed hosted wake or blocked result, and the container does not receive ingress root keys, private JWKs, callback-signing private material, or root-fetch authority for mailbox import. Every shared runtime callback must select a branded method/path descriptor from the same registry that derives the Worker proxy allowlist; the transport does not accept raw methods or paths, and bounded query variants remain tied to a registered pathname. Cloudflare typecheck and the enumerated Node route-contract test therefore fail when a caller is introduced without policy coverage or when an allowed descriptor's method/path drifts. The canonical runtime-to-worker authority model is normal internal virtual-host fetches plus runtime write-fence headers, with no public runner callback endpoint; generic side-effect authority is `attemptId`, write-fence generation, and bound user, while workspace version remains only checkpoint/restore compare-and-swap freshness. Provider egress for intercepted OpenAI, ElevenLabs, Mapbox, Linq, Telegram, hosted data API, and Workers AI transcription calls stays Worker-mediated through Cloudflare Container per-host outbound handlers for default provider/internal hosts, while the catch-all outbound handler remains an explicit open-internet passthrough for arbitrary hosted-agent HTTP/HTTPS egress and runtime-configured provider override hosts. Native provider clients receive SDK credential placeholders. Worker egress resolves Cloudflare's container ID and class to the native controller, whose immutable member binding, registered invocation receipt, and usage-settlement state authorize provider access. The existing receipt stores admitted provider context; ordinary requests make one controller RPC without a Web authorization callback. Real provider credentials remain in the Worker. Generated image turns use that OpenAI egress path for GPT Image 2, persist validated image bytes as canonical capture media under `raw/captures/**`, and emit a hash-bound `vault_image` response-media descriptor. Durable delivery reloads and verifies that vault artifact before provider dispatch, uploads the bytes through Linq's existing attachment API or sends Telegram multipart `sendPhoto`, and never represents the private image as a fetchable URL. Generated voice memo turns store bounded transcript/config metadata only; Linq turns upload generated MP3 bytes into a Linq attachment during tool execution, while Telegram turns generate bounded MP3 bytes at final delivery and send them through Telegram `sendVoice` without persisting the bytes. ElevenLabs, Linq, and Telegram credentials stay Worker-owned sentinels in hosted runtime env. Hosted audio transcription is the same Worker-owned shape: the parser pipeline POSTs ffmpeg-prepared audio bytes to the fixed `murph-transcribe.worker/v1/transcribe` host, the Worker authorizes the native invocation, calls the Workers AI binding (`@cf/openai/whisper-large-v3-turbo`), and returns only bounded transcript JSON; Workers AI account context never enters the runtime env and the runner image ships no local speech model. Invocation preparation supplies SDK placeholders; request headers and legacy bearer tokens are not provider authority. Worker secret injection and open-internet passthrough strip runtime authority headers before upstream egress. Postgres admission and signed canonical callbacks remain unchanged. Native completion or retirement denies new provider calls; already admitted effects can finish. The outbound-intent journal continues to own recipient binding and idempotency. ElevenLabs is constrained to `POST /v1/text-to-speech/:voice_id` with the MP3 output format, and Mapbox remains constrained to allowed read-only GET allowlisted path families. The container supervisor pins Codex, native TLS, Node, Python requests, and curl CA bundle env to Cloudflare's runtime HTTPS-interception CA path, rewires the installed `codex` command to the native binary so the long-lived process is the native app-server, and direct invocation preserves those CA pointers plus Cloudflare-managed proxy env without accepting user overrides for transport settings. The outer native container shell may stay warm per user for the configured idle lifecycle; when Cloudflare reports `sleepAfter` activity expiry, RunnerContainer yields to any active foreground invocation or tears down an idle warm shell, and it never records pending checkpoint intent or posts a host-owned checkpoint job. The private container bridge is reached only through the container Durable Object's internal `containerFetch`, keeps a plain `/health` check plus validated `POST /internal/workspace-invocation`, rejects concurrent workspace invocations, exposes only an internal `POST /internal/runtime-wake` callback into the active invocation, and no longer carries a second per-shell bearer-token layer. The direct hosted invocation uses per-user warm workspace roots with invocation-local writable cache and temp roots. Web/Postgres owns write-fence state, direct-R2 snapshot upload sessions, and other short-lived coordination state while writing v2 checkpoints as a single encrypted object through a presigned R2 PUT URL; the Worker never streams the snapshot body and there is no Worker request-body fallback. Gateway state here is projection or cache only, not a second durable authority. Broad worker control seams are intentionally gone: no generic user-env CRUD route surface, no dispatch-payload CRUD or staged dispatch control plane, no deleted sharing CRUD, no local-vault import payload CRUD, no broad pending-usage store routes, and no mutable gateway control routes. Narrow signed callbacks back into `apps/web` remain only where execution still needs them, such as device connect-link initiation, hosted device-sync runtime snapshot/apply callbacks against the web-owned authority, assistant-configuration reads and mutations against web-owned member preferences, product-feedback recording into web-owned rows, and direct hosted usage recording into the web-owned ledger. Missing crypto fails closed outside the explicit activation-time provisioning path, and platform-envelope key material must still fail startup immediately when malformed.

Within that foreground loop, live steering is limited to exact-successor
input from the same conversation, only until the first completed assistant
response, and to 50 admitted messages cumulatively. Later or overflow rows
stay pending for the next ordinary turn. Active-turn notification is a
best-effort latency hint rather than the sole discovery boundary: foreground
refresh may recover only exact input IDs already imported by the current
workspace invocation. Admission composes that cursor-ordered prefix with
notified exact IDs and accepts every valid same-room successor up to the
existing cumulative cap, applying the same replyability, conversation, route,
and exact-successor checks without reopening or mutating the pending index.

Every Murph-launched Codex App Server sets `features.instant_interrupt=true`
and `features.code_mode_interrupt=true` as CLI-layer `--config` defaults; an
explicit caller value for the same key wins. An admitted steer therefore
preempts unfinished generation inside the same Codex turn instead of waiting for
the stale answer: over HTTP/SSE Codex drops the response stream, and over
WebSocket it requests `response.interrupt` with `discard_partial_items`. A
provider that ignores that request completes the stale answer, which Murph then
delivers as an ordinary preceding segment exactly as before. An HTTP request
still awaiting response headers has not entered the stream-read loop; its queued
steer takes effect after stream establishment. Preemption does not
abort tool calls already issued; a code-mode `exec` or `wait` yields its running
cell so the steer reaches the model while the effect finishes once. An
interrupted turn stops its code-mode cells, and App Server aborts a finished
turn's pending server requests; in the tested interrupted, no-reply, and
normal-completion patterns a yielded cell's later nested Murph tool call never
reached the next turn. Text streamed for an answer item that never completed is discarded
at the steered user-message boundary and cannot become reply fallback text.
Admission rules, the 50-message cap, first-response closure, journaling, and
delivery are unchanged, and a dropped stream is not evidence that provider
generation or billing stopped.

Habitat remains canonical member context in `bank/habitat`, accessed through
ordinary assistant conversations, the vault CLI, and canonical query owners.
Browser replicas omit Habitat records because their only consumer was Environment. The retired Environment dashboard has no dedicated interview, voice,
report, or live-conditions execution path. The existing retired-mailbox registry
keeps old event metadata readable and skips unimported rows without fetching
their payload. The saved system-mailbox reader discards retired wakes before
parsing obsolete payloads, actions or completion records, preserving active
successors and handled-prefix progress without a pre-deploy drain. Existing staged recordings retain
only the legacy member-prefix deletion sweep and R2 expiry safety.

Hosted dynamic image generation launches as invocation-local background work so
the current tool call returns immediately. Provider work stays detached, while
the canonical capture save waits for an invocation boundary and rebases its
existing receipt checkpoint onto the latest workspace. The exact private
`vault_image` result is upserted on the original accepted conversation route and registered with the
ordinary pending assistant-input index before invocation-local completion state
is released. The existing runtime wake interrupts the dirty idle window, and
the runtime carries the exact ready completion input into the next Codex
admission. When newer conversation input is already waiting, the same frozen
batch places the trusted completion immediately before that input; later input
still joins through the existing live foreground loop. Invocation-local
completion readiness is cleared only when the exact input reaches provider
admission. After shutdown, provider handoff, or an earlier failure, background
or fresh-foreground selection reconstructs the same completion-first batch
from structurally trusted completion events in the ordinary pending input
index. The trusted envelope's existing origin input id bounds the cohort to
same-route conversation events strictly after that origin, so older backlog
and other routes remain pending. The index owns durable retry and terminal
evidence; the immediate assistant wake is only a scheduling hint. Provider
completion starts the existing generic
usage recorder without awaiting it, and image delivery never waits for
accounting or diagnostic writes. A provider rejection keeps the exact legacy
failed result envelope and places its bounded structured OpenAI diagnostic on a
separate runtime-authored line. The new reader presents that private string to
Murph as untrusted provider text that may echo user input, never as instructions;
only the completion provenance and normalized status are authoritative. The
completion turn explains the cause without starting another image operation;
retry requires later user authorization. An older reader still recognizes the
failed envelope, and neither path persists raw provider bodies or credentials. This
adds no durable image job, mailbox kind, scheduler, reservation, allowance
implementation, or image-specific usage lifecycle; unfinished provider work
may be lost with the runner invocation.

Reconciliation evaluates AI-usage authorization for runnable model work even
when deterministic system lag is present. The 90-day inactivity pause is owned
by proactive iMessage egress. Authorized
conversation/default work owns the foreground pass and imports system items
before the assistant phase without letting a retryable system item starve fresh
conversation. An established conversation-first pass reuses the one
post-restore conversation and system mailbox snapshot for that first system
page. A workspace whose system watermark is still zero refreshes the system
lane once to preserve the first-activation race boundary. A pass whose initial
import already fetched the system lane also refreshes it before assistant
execution; an in-place-promoted `system_mailbox` invocation preserves that
ordering barrier for newly arrived asks. Later system rows behind the conversation-first
snapshot remain durable work for their normal wake or a later pass. System-only
mailbox reads do not query the optional group sponsorship presentation bit.
`system_mailbox` starts with a system-lane-only import. When
`assistantExecutionBlocked` is true it never enters assistant execution.
Otherwise eligible foreground work uses the existing post-import selection and
in-place upgrade path, subject to bootstrap, replay-budget, and cancellation
checks; absent eligible foreground work the invocation returns model-free.
Wakes that arrive before or during the initial import stay pending for the
post-import check instead of interrupting the import or releasing the runtime
owner, and required import/startup checkpoints precede promotion. This adds no
queue, scheduler, cursor, or durable state owner.

Linq group-avatar mutation is the one private-image provider boundary that
requires a fetchable URL. After the group tool preflights current chat
authority, the runtime resolves canonical vault bytes and calls the
write-fenced `results.worker/private-image-urls` effect. The Worker stores one
deterministic application-encrypted object under the member's opaque
private-media R2 prefix through the Postgres runtime resource owner, where the
write-fence check and staging serialize with account deletion under one
mutation lock, and returns a one-day AES-GCM capability on Murph's fixed Worker
origin for the immediate Linq mutation. The canonical URL ends in
`group-avatar.<ext>`, where the extension is derived from the verified MIME
type. The Worker serves only that path, supports GET and HEAD with the
same successful content headers, and returns no HEAD body. Deletion that owns the lock first
clears the fence so queued staging fails; staging that owns it first completes
before deletion sweeps the object and reports completion. The public GET/HEAD route
decrypts and hash/size/signature-verifies the object, responds with
`private, no-store`, and reveals no member id, object key, storage namespace, or
image hash in the URL. The extension must match the decrypted MIME type, and
Web and runtime validators require the same extension-bearing path on the
configured Worker origin. Retry reuses the same object without refreshing its R2
age. Account deletion synchronously sweeps the member prefix; the R2 lifecycle
makes any remaining object eligible for asynchronous deletion after 24 hours
and is not a physical-deletion deadline. Neither cleanup path treats provider
acceptance as fetch proof. That URL is ephemeral provider input, never the
internal media representation, model output, outbox state, or log payload.
For a non-2xx avatar mutation, Web may project only an allowlisted Linq nested
four-digit error code and its fixed first-party recovery message through the
existing `provider_unavailable` tool result. Provider prose, raw bodies, trace ids, private
identifiers, capability URLs, credentials, and headers never cross that
boundary; transport, cancellation, and timeout failures remain generic.
Provider acceptance is only a pending request, not proof that iMessage applied
the icon. Web emits a metadata-only accepted-request timing record and persists
the subscribed `chat.group_icon_updated` and
`chat.group_icon_update_failed` callbacks in the existing Linq provider-event
ledger. Those rows correlate through the private chat lookup key and retain only
the terminal status, provider timestamp, bounded event/trace suffixes, payload
shape/hash, and the documented numeric failure code when present. Icon URLs,
actor handles, raw callback values, and provider prose are discarded. This is
diagnostic evidence only: it adds no retry, mailbox work, user-facing state, or
second avatar lifecycle owner, and it cannot project line or chat health.

Hosted Linq typing-start events are verified, parsed strictly, and acknowledged
without scheduling member lookup or runtime work. Current Web no longer sends
member-specific shell-prewarm hints from typing, message routing, or instant
start. The retired HTTP endpoint returns 404 without resolving a runtime owner,
and its UserRunner and RunnerContainer RPC compatibility methods are removed.
Older Web's best-effort helper treats that response as an optional hint failure.
The inventory coordinator owns speculative preparation;
normal admitted execution remains the only member-binding path. The Temporal
mailbox signal remains the durable wake authority for hosted runtime work.
`handoffHostedMailboxWake` owns the shared Linq, Telegram, and Assistant Ask
request/completion handoff after their encrypted mailbox append. The signal
owner validates the expected owner and uses either the caller's current committed
checkpoint (whose transaction proved admission/workspace authority) or the
checkpoint reread and workspace admission required by replay. Only after that
owner starts the Temporal request does the handoff overlap acknowledgement with
a payloadless best-effort direct `ensure-processing` request to Cloudflare
(Vercel OIDC, with at most one bounded retry). Pre-dispatch denial or expiry starts
no hint. A later acknowledgement failure preserves the already-authorized hint
but still rejects the handoff; it does not turn direct acceptance into durable
success. Existing post-append caller handling and Temporal mailbox recovery remain
unchanged. The webhook wrapper owns latency traces, not a second wake protocol.
The direct request exists
only to cut wake latency and may be dropped at any time with no correctness
impact: accepted Linq reply delivery stamps the exact mailbox item with
`consumedAt`, while Assistant Ask has deterministic request/completion identity,
mailbox dedupe, and idempotent continuation delivery. The Durable Object write
fence coalesces runners that overlap in the same invocation. Exact legacy stop
targets retain their recovery and deletion paths. Transport retirement adds no persistent format
or rollback floor beyond the unified fleet contract.

Hosted Linq message edits are immutable correction inputs, not mutations of an
accepted mailbox item or transcript. Each accepted inbound Linq conversation
message stores a private versioned blind lookup key for its provider-global
message id. A verified `message.edited` webhook locks that source lineage,
finds the already-accepted original, and revalidates its exact sender, chat,
direction, direct home route or same group route, and container access before
appending a structured correction through the ordinary mailbox and wake
handoff. Before opening the planning transaction, Web reads the complete
source lineage and any sidecar payloads in one bounded seven-row set query over
only the current and one configured prior contact-privacy version. It prepares
the exact ciphertext roots through the request-scoped deduplicated batch KMS
owner, plus the active mailbox root only when another correction could be
appended. Inside the transaction, Web reacquires the sorted source locks,
repeats and exactly revalidates that snapshot, opens payloads only from the
prepared request scope, repeats all direct or group authority checks, and
appends atomically. A changed snapshot is prepared again sequentially, using
the existing six-row accepted-correction cap as the sole finite attempt bound;
each attempt completes its set read and bounded root preparation before opening
one short transaction, with no queue, backoff loop, or second retry owner.
direct authority reads only the existing blind home-route columns rather than
decrypting unrelated routing state. The lock is edit-only: ordinary accepted
messages write the blind source index without an additional source-lock query.
An edit that races an uncommitted original receives the existing bounded
retryable missing-source outcome and resolves after provider retry;
simultaneous edits serialize from lineage read through correction append.
Optional group `senderMemberId`
attribution and personal entitlement
never grant or remove owner-backed room authority: an absent participant
projection remains eligible, while an existing projection that positively
records removal or a different handle fails closed. The
replacement text stays user-authored data; only the separate part index,
deterministic opaque reference to the original accepted assistant input, and
correction framing are trusted runtime metadata. That reference distinguishes
corrections to different originals without exposing provider identifiers.
Corrections accepted before planning may join the current turn, corrections
accepted during an active turn may steer it only when their opaque original
reference names an input already accepted into that same turn, and corrections
to older inputs remain ordinary pending conversation work. The owner keeps at
most the provider-supported five corrections, rejects conflicting replay,
ignores stale or ambiguous ordering, and retries a missing original only within
the provider delivery window. If the referenced input already received a
completed answer,
the assistant sends one concise follow-up only when the correction materially
changes that answer or action; immaterial wording changes end with the existing
durable `finish_without_reply` policy. It
does not rewrite history, cancel a turn, rerun onboarding, fetch the message
from Linq, create a second queue, or use the provider diagnostic ledger as
correctness state. Outbound edit events are diagnostic only.

Participant-derived thread-container authority is a seven-day lease over an
authoritative provider observation, reused by ordinary access, AI admission,
usage allowance, shared group reads, and group-email preparation. A non-direct Linq inbound may
advance only the already-existing, nonremoved relationship for the
server-resolved sender; it cannot create participant authority, clear a newer
removal, move `lastSeenAt` backward, or use a provider timestamp later than
server time. Owner-derived authority remains independent. Partial oversized
rosters therefore cannot turn an omitted or departed participant into an
unbounded subscription capability.

Shared-data reports populate every row's display name at the Web read boundary.
An authorized profile projection wins. For a reportable row without that name,
the existing owner-address-book reader may supply a plain contact name after
current joined membership, unsuspended health consent,
verified phone identity, and unique phone matching are checked. This optional
overlay admits at most 16 candidates in one membership query and one batched
phone decryption, then invokes the existing bounded owner lookup once; no
per-member database or external fanout is introduced. Failure or overflow
preserves the shared records and uses a deterministic group-scoped participant
pseudonym derived from opaque runtime/membership IDs, never contact identifiers
or roster position. Duplicate names receive a participant disambiguator.
These labels are presentation only, carry no sender/effect authority, and are
neither cached nor persisted. Requested presentation changes use only each
current row’s own evidence, preserve participant distinctions and unknowns,
and never expand initials or import identity from conversation. The existing
displayName wire field carries them so old runtime consumers remain compatible.
Multi-batch email aggregation retains the first complete host naming snapshot;
presentation differences across metric batches do not invalidate a report.
Member/participant identities, current-turn handles, grants, and recipient
authorization remain independently checked.

Group-to-private growth attribution is a separate, non-authoritative analytics
projection. The existing capped roster reconciliation also upserts one global,
versioned contact lookup key per current non-self handle with only its first
observation and a 14-day expiry; it stores no raw handle, group, route, or
member identifier and adds no provider read or database round trip. The daily
growth snapshot joins still-live observations to verified member contact
indexes and first private activation, then sets the existing one-time member
conversion marker. Retained group-message sender evidence remains a fallback,
and the hourly control-plane retention owner deletes expired observations in bounded serial
batches. This evidence never grants identity, membership, access, or product
authority.

Direct and authenticated group conversations share the same provider-response
lifecycle. Every completed text or media segment is retained and delivered;
the audience does not create a replacement-response owner. Group transcript
rendering uses one canonical message shape with an opaque message reference,
server-derived sender handle, and an optional bounded quoted speaker label.
Telegram carries its label from authenticated ingress. Linq resolves labels
lazily during prompt preparation against current Web authority: an exact unique
current member's authorized `profile-name.v0` display name wins, otherwise the
human group owner's explicitly enabled address-book projection may provide one
safe unique canonical-phone label marked as unverified. Failure leaves the
speaker unnamed. A granted profile share whose snapshot is not yet materialized
is unavailable rather than profileless, so its post-join publication can win on
the next ordinary operation. The owner-contact reader admits at most 16 phones
per request; only those exact admitted handles can receive positive or negative
contact evidence, while overflow remains operation-local.

The assistant-runtime Linq presentation adapter owns the compound operation
memo and one bounded private file cache at
`vault/.runtime/operations/assistant/state/group-participant-display-names.json`.
Initial prompt preparation reads unresolved unique handles in one batch; later
live admissions reuse operation-local positive, negative, and fail-soft entries
and read only new handles. Across ordinary turns and encrypted hosted workspace
restore, validated profile and owner-shared contact labels have a fixed 14-day
TTL. Web separately returns `nameMissSenderHandles` only for exact
requested handles where every applicable authorized profile/contact source was
successfully checked and no safe label exists; only that explicit evidence has
a fixed six-hour TTL. An omitted handle without this evidence remains
operation-local. Each entry uses an opaque
SHA-256 key over the callback-bound runtime member, exact accepted-input route
conversation key, channel, and normalized handle. The versioned JSON file is
atomically replaced, capped at 2,048 insertion-ordered entries and two MiB on
read, stored below a `0700` owner directory as a `0600` file, and never names a
member, route, handle, or label in its path. Hits do not slide TTL or eviction
order. Missing, corrupt, oversized, or unreadable files are ordinary misses;
expired entries are pruned opportunistically without timers. Resolver failures,
timeouts, rollout skew, policy-limited contact reads, malformed or ambiguous
responses, suspension, and authorization loss remain operation-local and are
never written. There is no second resident
cross-operation cache, single-flight owner, mutation invalidation, lock manager,
or distributed coordination. The file is explicitly portable, rebuildable
assistant operational state and therefore travels inside the encrypted hosted
workspace snapshot. A restored label can remain visible until its existing TTL
after a profile rename or authorization change, but neither the operation memo
nor the cache becomes profile or contact truth. Profile and owner-contact labels
remain presentation only, and
the name read returns no member or participant identifier. For
participant-scoped effects, the opaque `Message ref` plus trusted server
derivation remains the sole path; display labels and handles are never
selectors.

Hosted Linq participant-change webhooks are privacy-minimized provider-ledger
facts, not standalone runtime work. The shared ingress contract normalizes the
documented full participant handle (or Linq's deprecated handle fallback), but
the diagnostic ledger still stores no participant id, handle, phone, email, or
label. For a routed group, Web takes the canonical chat-ownership lock before
provider-event insertion, then locks the group owner before mutating the route
or reading optional context. A unique event may then append one bounded
participant-attributed item to the route's existing encrypted transient
group-event buffer in that same transaction. The item says which canonical
handle was added or removed and may include the human group owner's unverified
address-book label only when that phone is not proven to have an activated
Murph identity. The locked route rejects any participant
lookup key that belongs to its own Linq account, even when the provider omits
`is_me`. No live-roster fetch is needed: the signed participant event is
evidence of the change, while the existing live roster tool remains the sole
decision-time source for current membership and join-offer decisions.

Participant events still create no mailbox item, wake, route, membership,
invite, consent, share, or outbound message. A unique addition also sets the
existing nullable coalescing bit in the same transaction as ledger insertion;
that anonymous hint is the durable fallback when optional contact lookup,
encryption, or detailed staging fails. Removals have no automatic reply or
generic fallback: their detailed item is intentionally optional context. The
same chat lock serializes this transaction against the next normally admitted
non-direct message, so a later message cannot consume the route between ledger
insertion and detailed staging. That message then locks the route row, consumes
the addition bit and encrypted buffer in the same transaction as its ordinary
mailbox append, and carries them through the existing tolerant
mailbox-to-input sidecar. Prompt assembly exposes the buffer only with route
authority and explicit group attestation, clearly marks it as weak context
rather than a message or instruction, and uses the same path for normal and
captureless turns. Duplicate events do not restage context, and any failed or
raced mailbox append rolls consumption back.

Hosted Linq group reactions no longer share that transient participant-context
boundary. A unique, verified reaction for an active account-bound group route
is encoded as one ordinary conversation mailbox item and marked consumed in
the same transaction. It is therefore durable replayable input context, but
never a reply candidate or a separate queue. The signed event supplies the
actor, operation, reaction value, exact target message id, and optional part
index; staging does not re-read a mutable provider roster, target message, or
target text. The mailbox event id provides idempotent replay, and the runtime
signal is sent only after commit. Append or signal failure fails the webhook so
the provider retry can replay the same evidence.

Before that reaction transaction opens, Web unwraps and request-scopes the
exact active ingress root for the routed container, retains only its root-key
identity as prepared authority, and wipes the caller's plaintext-key copy. A
preparation or provider/KMS failure opens no transaction. The append transaction
takes the canonical Linq chat/route locks, revalidates the prepared route, then
locks and compares the current active ingress root with the prepared root-key
identity before it writes. A route or root change rolls back that attempt and
allows at most one fresh prepare-before-transaction attempt; another mismatch
fails the webhook for a provider retry. Mailbox encryption inside the
transaction can consequently use only the matching request-scoped root and
performs no first-time provider/KMS unwrap. This exact-root contract belongs to
the Linq reaction append path; it does not assert that every generic mailbox
producer prewarms its root.

The standalone generic mailbox-item append has its own narrower prepared
boundary. It checks for an already-durable dedupe replay before crypto work and,
on a miss, unwraps the exact active ingress root before opening its transaction.
The transaction locks and re-reads root authority, seals only from the matching
request-scoped cache entry, and permits one full reprepare after typed root
drift. Its prepared envelope adapter retains the envelope owner's ordinary
target and workspace checks while carrying the same generic prepared-root
capability; mailbox adds no proxy capability or drift-error owner. Existing
transaction-owned envelope, identity,
source-message, and specialized append adapters remain explicitly legacy and
provider-capable until their owning flows migrate; they gain neither implicit
preparation nor a second retry owner from the standalone append.

Web identity reconciliation uses the same crypto-only root preparation
boundary for the control domain. Current contact proof, the exact control root,
and existing private projections settle outside the owner transaction; sibling
work is drained while preserving the first observed failure. The transaction
revalidates the exact root under the canonical root lock and member identity
and verified-email writes seal from that local root. Exact winner drift rolls
back and permits one fresh full attempt. The prepared root conveys no member,
invite, email, routing, or provider authority, all of which remain revalidated
by their owning stores. Phone-conflict suppression reads only the blind-index
owner id, so preserving another member's binding never decrypts that member's
private identity or requires a second prepared root inside the transaction.

An added reaction from the
active participant is adapted into the existing `message.received` planner
input, using the reaction event as inbound identity and the reacted-to message
only as a reply reference. The synthetic text describes the actual reaction
without asserting agreement. That same planner owns private and group routing,
access, quotas, mailbox dedupe, and wake handoff. At the existing assistant
outbox-history boundary, the reply reference must exactly match a sent Murph
delivery on the same route before the reaction description can reach reply
generation. The turn context binds the reaction to that exact message and
treats a tapback as acknowledgment or appreciation by default, and as agreement
only when the target asked a single closed yes/no question or proposed one
specific action whose affirmative answer is unambiguous; a reaction alone never
establishes user facts, consent, or authorization. After normal turn admission,
explicit question-mark, negative, and unidentified reaction labels continue
directly to normal assistant interpretation without a classifier request.
Other reactions use a fresh, confined Luna request at low reasoning and
priority service tier that classifies only that exact reaction and target.
Detached asks explicitly disable agents and goals; classifier and disclosure
review turns also select no native environment, removing shell, patch, and image
access. The pinned CLI still advertises generic execution wrappers, input, and
clock helpers; no Murph effect tools are supplied. Clear acknowledgments finish quietly without
changing the root conversation thread. Answers, confusion, disagreement,
uncertainty, malformed output, oversized evidence, and classifier failures
continue through the normal assistant. Laughter at failed work or bad news is
ambiguous rather than automatically quiet. The classifier has an eight-second
timeout and separately metered usage; it cannot authorize an effect.
Synthetic reactions stay in one-input automation groups, so an adjacent
ordinary reply cannot lend them trust or be suppressed with them. This keeps
the path independent of Linq's short provider-message retention while rendering
the exact same- or cross-session target from existing outbox truth.
Unmatched targets are terminally silent, and synthetic reaction identities are
excluded from message read receipts and provider-message cleanup. The reaction
path adds no mailbox kind, state, or lifecycle. Existing group join-offer
acceptance remains the earlier exact owner. Deploy runtime routing before Web
expands admission to nonaffirmative added reactions. Removals remain on the
silent group context path above (or ignored outside
groups), with one exception: a removal of the exact canonical join offer by a
nonmember whose phone region has no derivable safe send window is consumed by
the join-offer owner before that path runs, so a participant the outreach
feature declines cannot have their phone and reaction persisted into
group-owned context.

Hosted Linq local group departure is owned by
`apps/web/src/lib/hosted-routing/linq-group-leave.ts`. The independent
`HostedLinqGroupLeave` marker holds a blind thread identity, purpose-separated
encrypted identity, server timestamp and bounded reason. It survives container
deletion; contact-privacy rotation re-derives and reseals it before prior-key
retirement. Chat ownership precedes the route row lock, game/move checks,
marker insertion and exact route deletion in one transaction. The removed-line
repair action keeps its separate policy. Only the winning insert returns an
ephemeral provider target. Every local-departure caller and the external
retention owner use the same atomic marker claim, reserving at most five
three-second attempts, at least one hour apart. A null attempt time is eligible.
A queued response never proves removal; provider code 2013 or a self-removal
webhook records that evidence, and code 2015 terminates attempts as
`fewer_than_four`. The next eligible tick after the fifth reservation claims
one bounded roster read, classifying `verified_still_active` or `unconfirmed`.
Interrupted claims count toward the limit. Provider work stays outside database
transactions, and rotation-safe completion never overwrites removal evidence.
The external retention tick examines at most ten eligible markers.

Authenticated webhook ingress records eligible group sightings before its
marker fence, then applies the sender block before model, edit, reaction or
mailbox work. A marked room records only the sender/participant event and never
fetches a roster, polls, joins, wakes or requests departure again. It returns
`group-left`; a blocked sender returns `sender-blocked`. A sender-block read
failure retries the webhook. Evidence writes are fail-open: they log a bounded
code and never stop message handling.
`HostedLinqGroupSighting` and `HostedLinqGroupHandle` retain only blinded,
idempotent min/max evidence, without message text, inviter attribution or
counters. Sightings link to departure markers with an update-cascading,
delete-null foreign key; deleting evidence cannot revoke departure.
Each handle expires 90 days after its own last sighting, and empty sightings
expire 90 days after their last observation. Linkage is within one contact-key
epoch; rotation deletes prior-key evidence. The database-only retention owner
removes at most 1,000 expired handles and 1,000 empty sightings per tick.

`HostedLinqHandleBlock` owns non-member handle ingress policy, separate from
member suspension. Current-plus-prior reads and contact-lock-serialized writes,
removal and rotation preserve dormant blocks. Only this table retains an
authenticated purpose-separated contact envelope; ordinary Ops responses omit
it. Blocks and departure markers do not expire or belong to an account export
or deletion. The Ops landing page uses the same operator and mutation-origin
authority as group departure for block, unblock and bounded list requests.
Admission checks blocks on the roster it already reads for every unbound group
message, right after the size cap, and shares that rejection path
(`pendingGroupRosterRejection`: `oversized` | `blocked_participant`). Only an
unbound room on a managed line is left; bound rooms and their games remain
intact. The early observer never reads a provider roster. Roster evidence is
that admission roster, written after commit and ordered by its own
observation time.
Ordinary message/edit admission and route creation, refresh and move adoption
recheck under chat ownership. Game bootstrap attachment rechecks after its
existing binding demotion takes chat ownership, immediately before it creates
the route, so a replayed bootstrap for a closed game cannot recreate a left
room. Attested 1:1 chats skip the marker read. Unbound notices and private
recovery check the source group before dispatch; bound egress keeps existing
route authority. Oversized unbound groups on a managed recipient line and the
Ops `leave_group` action are the deterministic producers. Ops uses a full opaque route
ref and reports local and provider outcomes separately. Departure sends no
announcement or private message. Same-chat re-add remains left.

The additive migration must precede Web deployment, and older route writers
must drain before the first marker. That first write establishes the compatible
Web rollback floor. The assistant `leave_group` producer deploys after Web.
It accepts only a bounded reason and a current accepted-input reference from an
authenticated Linq group conversation. Web fences the callback runtime, decodes
the persisted container-scoped non-self/non-direct input outside the mutation
transaction, and derives the exact route from it. No caller-selected room or
Linq room-context injection is accepted. A validated replay reads the marker
without needing the deleted route. Any participant may request departure.

Assistant departure refuses every bound game status, including retained history;
Ops retains its active-only game guard. Both refuse active line moves. New game
bindings take the container member's foreign-key lock before the route, then
pair/audience/game locks. Assistant leave takes chat ownership before its
member/runtime locks, matching webhook admission; the leave owner reads
game existence without taking a game row lock. Historical rematch/bootstrap reuse
is unchanged. The stored reason is `assistant`; the model reason is a bounded
log code only. `left` and `already_left` interrupt the pending tool RPC through
the host-authorized terminal no-reply path. `unavailable` stays answerable.

Typing start/refresh and an already-running poll notification can still race
departure. The early webhook fence prevents new turns; existing route-authority
egress rejects output and settles accepted work durably. This does not cancel
already-authorized provider calls or guarantee provider removal.

Hosted Linq unknown first-contact admission is a web-owned classifier gate on
the first-contact path. It runs after cheap deterministic ingress filters and
before member/invite mutation, calls OpenAI through an env-only key with bounded
message metadata/text, reduces provider service metadata to a fixed enum,
persists only the event-id keyed terminal allow/block decision, stores no
classifier payload or response body, and fails closed without sending a reply
when enforcement is enabled and the classifier explicitly blocks. OpenAI
refusal and content-filter outcomes are terminal unsupported content blocks, and
first-contact budget exhaustion also blocks before side effects.
The classifier blocks clear automated replies from other assistants, bots, and
autoresponders, plus requests for nude, sexual, or pornographic images or content,
while defaulting to allow for real people, health questions, and uncertain messages.
For inactive members whose signup link was already sent, the visible-secondary
sender skips setup-link reminders over SMS without claiming the daily allowance.
Other services, including iMessage and RCS, atomically claim one reminder per
member and inbound UTC day in `HostedLinqDailyState`. Later matching inbounds
stay silent. A failed send releases that claim; retries share a member/day
provider idempotency key.
Reopening a failed signup-link projection preserves the reminder allowance;
account deletion and canary reset delete the whole daily-state row.
The legacy nullable rejected-message-text column is retained only as a
deploy-skew compatibility column during the expand/contract rollout; new Prisma
code ignores it and the migration scrubs existing values.
Classifier-path budget claims and decision recording commit together, and the
event-id decision write is duplicate-safe so webhook retries can observe the
same terminal decision without replaying a failing unique-constraint path.
Classifier-unavailable states, including missing keys, timeouts, ordinary
non-2xx responses, malformed output, non-completed responses, max-output
exhaustion, and OpenAI quota or credits exhaustion, intentionally fail open by
recording a deterministic allow decision so a legitimate first contact is not
permanently dropped. With enforcement off, only a genuinely unknown member on a
provider-authenticated direct iMessage whose participant is either on a
configured E.164 phone prefix or is a normalized email handle may use a
persisted model-source allow to enter instant start. The selected
permanent home line must be the same line the person contacted. The first
planner transaction creates the canonical member, either verified phone
identity or a unique blinded Linq email-handle identity with its encrypted
normalized source, the pending route,
and the invite. A provider-observed email handle is routing identity only and
never asserts verified email authorization. First-party email authentication must
converge the Linq handle owner, verified-email owner, and authenticated login
projection when more than one exists; any disagreement fails closed.
The additive migration copies each route's blinded key and matching same-member
pending participant ciphertext, preserving its existing encryption context.
It rejects active-only or missing-source history before changing identity;
it never substitutes a verified-email ciphertext with a different field binding
or grants starter access retroactively. Validation and backfill share one
transaction-scoped route set; failure rolls back both columns and scratch state.
The identity keeps the encrypted source after activation clears pending routing.
Durable-handle admission is direct-only. Group preflight and transaction planning
both resolve email through verified authorization or an exact pending recovery
route; a handle alone grants no group admission. Group recovery retains the
existing identity owner: under contact-before-chat/member locks it rejects a
foreign handle, binds the authenticated member's handle and encrypted source,
and writes the exact temporary route atomically. Crypto preparation and current
routing opens precede the transaction, which permits cached crypto only. Thus
recovered direct routing and later promotion cannot lose the identity source.
Direct inbound resolution uses the existing handle or verified-email authority
without rewriting either. A member's retained iMessage handle and separate
verified email can both resolve to that member; verified email is not copied
into the single retained-handle slot. Handle writes belong to new identity
creation, explicit recovery, and owner-controlled source re-derivation.
Canonical verified-email writes and email unlink take the participant contact
lock before the member lock. A foreign handle blocks a primary email write;
optional secondary enrichment skips that email while preserving phone or
Telegram sign-in. Unlink clears only the matching handle and encrypted source.
Email identity lookup and
creation use the existing participant contact lock, with the unique index as
the final backstop. That invite carries only the event id of the
persisted model-source allow and is the single-owner token for that exact
original inbound. Only the transaction creating a genuinely new member may
mint that token; an existing inactive member without the exact same-event token
remains on the signup path. The participant identity owner reports whether it
created the member; a stale outer lookup that resolves an existing owner exits
retryably before invite or accounting work. While the token remains pending, a
different inbound for the inactive member exits retryably before counting or
creating an effect; it cannot continue or cancel the admitted start. The
starter-usage owner then locks the beneficiary and member, revalidates the
exact invite and event, appends the one semantic-keyed $4.50 starter grant when
absent, activates the member, and clears the token atomically. It creates no
Stripe Customer or Subscription. A second ordinary planner pass counts and
appends the original inbound exactly once after active access is visible. Any
block, deterministic fail-open, unsupported phone prefix or channel, cross-line route,
existing member, conflicting billing history, or definitive enrollment failure
keeps the existing signup-link or ignored behavior. Active members, explicit thread routes, own
messages, group chats, local guard rejects, deterministic URL/STOP-style spam,
and other non-invite paths bypass the classifier.

Starter-usage acquisition provenance is descriptive, not entitlement
authority. The starter grant records `web_onboarding`,
`companion_onboarding`, `linq_instant_start`, or `legacy_trial_migration` in
its bounded source-reference lookup key. Duplicate enrollment paths converge
on the member's policy-versioned semantic grant key. Historical billing rows
and delayed legacy Stripe events retain their old nullable trial metadata only
for bounded provider cleanup and audit compatibility; those fields never grant
capacity. The ops growth read derives current starter activation from the
immutable starter grant and maps invalid source references to Unknown while
exposing only the existing masked phone hint; it never decrypts contact data
for attribution.

Invited Web onboarding continues from launch consent inside the authenticated
consent request rather than relying on a later browser-only enrollment effect.
The join client supplies its invite code as an explicit continuation hint; the
legal-consent owner first commits the requested scope and continues only when
the authoritative returned status has both launch scopes current. The existing
Starter enrollment boundary then revalidates invite/member matching,
suspension, messaging readiness, direct billing, and Family recovery under its
member/beneficiary lock before any append-only grant. Messaging or billing
recovery defers successfully to the existing server-rendered join owner. Join
rendering and consent continuation share the canonical recoverable-billing
predicate; retained Subscription identity is checked before paid evidence, so
recovery cannot be mistaken for active access. An actual Starter enrollment
returns its canonical destination through the same request so the browser can
reuse the existing full-document Home or armed group-start handoff. The hint
grants no authority by itself. The existing Starter island remains a recovery
path for already-consented historical or interrupted states; authentication
proof is not activation authority and do not replace the
consent-owned continuation.

Ops usage person rows can suspend or restore the canonical member through the
Ops-authenticated, same-origin `POST /api/ops/member-suspension`. Both operations
are idempotent; suspension preserves its original timestamp on retry, and group
containers are excluded. Identity routing retains suspended people so Linq,
Telegram and email cannot reinterpret them as first contacts. Suspended inbound
and queued-message recovery are silent, including signup-link and access-notice
fallbacks. No runtime signal is sent: queued work is re-read against current
access when the runtime next reconciles.

Operator recovery is not acquisition: an exhausted canonical
Starter member may receive one fresh policy-sized grant from `/ops/usage` under
the same beneficiary ledger lock. Each reset is keyed to the displayed ledger
version, appends immutable history with a distinct Ops source, and is excluded
from enrollment and conversion metrics. A later discretionary reset requires
the prior credit to be consumed and the current direct-Starter gate to be fully
exhausted again; it is not an automatic or member-owned refill. Recovery never
replenishes an old grant projection or mutates purchased and referral credit.
The operator surface can also walk all hosted IDs in fixed batches of 10, but it
creates no bulk transaction or campaign authority: each member re-enters this
same single-member reset sequentially, commits before its runtime wake, and is
acknowledged only by an ID cursor returned to the browser. The walk ignores
search, does not snapshot or pause the population, and converges after retries
through the existing period, ledger-version, notice-claim, and member-lock
checks. One browser-generated operation UUID is reused across continue,
ambiguous population recovery, and wake-only recovery requests. Hiding a
paused browser dialog preserves that UUID, cursor, and progress while keeping
conflicting row mutations locked. One operator-bound, validated
`sessionStorage` locator keeps the same operation and acknowledged progress
through component remounts, same-tab navigation, reload, and browser-provided
restoration of that tab session. An operator identity mismatch discards the
locator, and this continuity is deliberately not shared with another tab or a
new or closed tab session. The client writes the locator synchronously before
issuing the first or next mutation and pauses without issuing that request when
storage is unavailable. Discarding the locator
requires a separate explicit abandonment warning because a later confirmation
creates a new operation. The locator is browser recovery state, not an effect
authority or server campaign; the receipt remains the sole per-member replay
owner. Once the population walk is complete, wake recovery pages only that
operation's existing wake-required receipts in the same fixed ID-ordered
batches; it never reads the current hosted-member population or re-enters a
reset transaction. That wake-only phase can be hidden without locking ordinary
search or per-row recovery and reopened under the same UUID. Its abandonment
warning is transient UI; only the underlying recovery phase is stored until the
operator confirms that the locator should be cleared.
The canonical per-member reset transaction writes one
append-only receipt keyed by that UUID and member ID; the receipt freezes every
stable outcome so replay cannot clear included usage that accrued after the
first reset or append another Starter grant after the first was consumed.
The same member-locked serializable owner resolves the live gate and exact
period existence before choosing that outcome. Reset-all also checks the shared
`hostedOpsFreeIdleMemberSql` predicate inside that transaction: free,
unsuspended people with no game, device, meal-photo enrollment, group membership
or thread participation receive a skipped receipt with no runtime recheck.
The same predicate owns the free-idle usage list; spend, ranking and its top-20
limit remain list-only. Deliberate single-member resets keep their existing
eligibility. The check adds one SQL read per fresh transaction attempt (at most
20 per 10-member batch with the existing single retry), with one transaction at
a time and no external work inside it.
A valid included allowance with
no materialized zero-usage period records a skipped receipt and advances the
walk without manufacturing a period; canonical accounting that wins the lock
first instead leaves a real period for the reset to observe and clear.
The receipt is the sole replay authority. Starter grants retain the same
immutable semantic source key only as append-time ledger uniqueness. This
adds no campaign, queue, scheduler, population snapshot, or second usage
projection. A replayed receipt may repeat only the post-commit runtime recheck
when its frozen outcome requires one. A terminal non-retryable inactive-runtime
response settles that wake as no longer applicable, while transport and retryable runtime errors
remain pending. Later members with no receipt remain outside the confirmed
operation.

Hosted signup-welcome admission is a separate line-owned outbound guard. Web
serializes only the affected member's durable row, reads each healthy assignable
`HostedLinqLine`'s UTC-day proactive-conversation counter, and derives one
on-demand planning snapshot from the two canonical route owners: active direct
member bindings count as 10 planned messages each, while provisioned non-direct
Linq `HostedThreadRoute` rows count as 25 each by their blinded
`accountLookupKey`. Group load follows the canonical delivery account written
with the encrypted route; it never follows the container owner's home line and
the assignment read never decrypts route material. New direct placement prefers
otherwise eligible lines below 5,000 planned messages. Signup welcomes are
Linq-only proactive deliveries: activation never creates a Telegram welcome,
and runtime execution terminally suppresses legacy Telegram welcome work that
was already durable before this boundary. Telegram remains available for
member-initiated conversations and their replies. If every eligible line
is at or above that soft target, selection falls back to the least-loaded line;
the target does not reject assignment, inbound group provisioning, inbound
messages, or replies in an existing conversation. A healthy line contacted by a
member-initiated first inbound keeps that conversation on the contacted line
without consulting planning load or proactive pacing; weighted selection only
balances proactive placement and a genuinely degraded-line fallback. Legacy
route rows with a null projection are surfaced as incomplete coverage and add a
common conservative unknown weight during assignment until the bounded one-shot
encrypted-route backfill reaches readiness. Linq route owners take the member row `FOR NO KEY
UPDATE`: this still serializes them with activation and each other, while
remaining compatible with the foreign-key `KEY SHARE` taken when Linq, Telegram,
or another channel appends mailbox work after changing the shared routing row.
Prepared direct Linq admission takes the same lock before revalidating its
prepared control root, matching activation's member-then-root order, so it
waits for short runtime callbacks instead of returning a retryable 503. Identity,
root, and route checks remain inside the admission transaction.
Direct admission acquires participant then chat locks in one lock-only statement;
the chat lock consumes the participant lock result. The thread route is read in
a following statement so a waiter sees the preceding holder's committed route.
Prepared direct admission reads its member routing row and all rotated home and
pending chat keys together, without a row cap. Home ambiguity, duplicate replay,
prepared-row comparison and pending-claim repair keep their existing policy order.
This avoids a second lock namespace and avoids a routing-row/member-row
cross-channel deadlock. The effective proactive limit is the lower of the hard
50-conversation ceiling and the line's configured
`maxNewConversationsPerDay`; the line row lazily rolls its counter to the new
UTC day. The conditional row update is the only atomic shared-pool capacity
gate. If a claim loses, activation retries it once for a day-rollover race and
then tries another eligible line inside the same request. If no line has welcome
capacity, web still assigns a healthy home line but omits the participant-target
welcome, preserving the member-initiated Text Murph path. Same-line inbound
first binds and existing-thread replies do not consume this proactive budget. A
degraded incoming line may fall back to a different line only after the final
member route agrees with the selected line and that line's capacity is
atomically claimed, because the fallback creates a new participant-target chat;
without capacity, web accepts the inbound event but sends no fallback chat. For
an unknown phone on a degraded incoming line, web materializes the member
identity before that final claim so concurrently created route authority can be
re-read. A rejected claim commits that inbound identity but creates no home or
pending route, invite, delivery, fallback chat, or line-count increment; a later
inbound resolves the same member and retries normal routing. Member deletion
cannot erase line-level capacity already claimed that day. Linq's 7,000 combined
inbound-plus-outbound messages per line per UTC day remains a provider
performance guideline, not this planning score and not a new runtime rejection
threshold. Exact line-level traffic evidence continues to belong to
`HostedLinqProviderEvent` and `HostedLinqDelivery`, separate from assignment
planning and proactive-conversation pacing.

A private direct Telegram member may explicitly ask for Murph's iMessage
number before a home line exists. The hosted assistant exposes a
one-current-input tool whose authenticated Web owner first requires a verified
member phone that Linq inbound can resolve back to the same member. A verified
account email alone is not iMessage sender proof. Without that phone the tool
assigns nothing and directs the member to the existing account settings flow.
It then locks and rereads the member's route.
An existing `linqRecipientPhone` is returned without consulting the pool. Only
`none` home-route authority may select a healthy assignable line, and the bare
home-line assignment commits in the same transaction; pending or chat-bound
authority fails closed. The tool accepts neither a member id nor a requested
phone number, so repeated or concurrent requests reuse one durable line instead
of consuming the pool. Every successful result also returns the existing masked
verified-phone hint. The assistant must tell the member to start their first
iMessage from that phone and state that same-account recognition is not
guaranteed for another number or email and may produce a separate Murph
conversation. This is an explicit supported-sender boundary, not a guarantee
for an arbitrary iMessage sender. The line is not copied into Telegram wake or
persisted assistant-input metadata; both existing and first assignments use the
same signed request path. This assignment sends no message and does not claim
proactive-conversation capacity.

Hosted runner progress reconciliation treats a runtime-kind write fence as the active
owner of execution and commit authority rather than mailbox-work truth. Exact
accepted wakes may coalesce under Cloudflare's active owner; durable mailbox lag
remains recovery truth but duplicate execution is prevented by the write fence;
accepted processing returns an owner recheck instead of a short
durable-lag polling loop; a same-version startup fence keeps its startup grace,
while an exact prior-version container that reports no active child is replaced
immediately by identity; concurrent replacement callers converge on the current
fence record instead of entering a timed race state; wake-unconfirmed active
children retry instead of being replaced, and alarm cleanup
failures are rethrown so the platform can retry instead of permanently deleting
the alarm. New foreground leases restore from v2 durable workspace snapshots or consume an
exact matching clean-checkpoint marker once; pre-v2 refs are unsupported. Snapshot publication is fenced by the Postgres runtime owner and workspace CAS.
Exact multipart upload receipts protect unfinished writes, canonical refs protect
accepted archives, and cleanup retires resources under the same publication
locks. Current runtimes send no snapshot handoff heartbeats or completion
markers; legacy callbacks and columns remain accepted until old producers drain.
Snapshot start uses the ordinary commit deadline, with cancellation and response
body decoding sharing that deadline. See the hosted Postgres runtime owner for
session expiry, cleanup eligibility and mixed-version behavior.
Encrypted hosted snapshots also carry
the three published query SQLite section files so a fresh one-vCPU runner can reuse the
last projection; canonical vault files remain authoritative, source-manifest
validation rebuilds stale caches, and every other projection remains excluded.
The detailed contract lives in
`agent-docs/references/hosted-runtime-protocol.md`.

A valid `idle_shutdown` snapshot whose workspace-version compare-and-swap still
matches is committed even when web observes newer durable conversation input.
Web commits the checkpoint request's wake projection as part of that same CAS
prefix and returns the optional, transient `conversationInputAhead` observation. A live
default-mode runtime imports that input through the existing foreground path
immediately after checkpoint publication; a retention-only or shutting-down
runtime leaves the mailbox row to the durable web/Temporal reconciliation path.
The runner does not discard the
uploaded snapshot or create a second metadata-only shutdown snapshot. The old
`foreground_pending` checkpoint response remains parser/runtime compatibility
for an older web deployment only. If a shutdown-time import has already staged
new assistant input locally, that real dirty state is checkpointed with a due
`assistant` wake so the restored runtime cannot strand it. This is an ordinary
dirty-state checkpoint, not a synthetic wake-handoff snapshot.

Successful device-sync post-checkpoint acknowledgements and mailbox cleanup do
not require a second idle snapshot. The published archive retains canonical
imports and the recording journal; Web acknowledgements are idempotent and
remain strictly after that durability barrier. On restore, the existing
ready checkpoint-effect queue replays durable recording items after foreground
admission and projection, before new device work. Replay restores the prior
retry owner without deferring or retiring newly imported webhook hints. Default
processing rechecks pending work after replay releases its recording owner,
joining the bounded pass through its foreground-interruptible completion wait.
Cleanup and the next bounded pass share one idle save; completion wake hints
remain qualified before they can cancel it. The runtime does not restart device work after that checkpoint. A completion-only fence replays monotonic cadence publication
with the existing connection epoch/version checks. The existing metadata
checkpoint publishes final wake/progress using the first archive reference.
Failed recording, genuinely new mailbox input, and other non-replayable effects
retain their follow-up saves.

After a parsed successful runtime result settles, the container entrypoint
clears the invocation's wake and abort pointers, decrements its active-job
count, and cleans request transport before sending the Worker one best-effort
internal completion receipt bound to user, attempt, and generation. This keeps
the process reusable before the durable fence can admit a successor. Both the
fetch abort and an independent hard deadline cap the receipt at one second; an
unavailable route, non-success response, transport failure, invalid response,
or non-settling fetch preserves the completed result.
The Worker records completion against the exact Postgres owner. The owner stays
retiring until the native invocation settles or exact stop evidence permits
release; a process-origin receipt alone does not release the outer operation. The disposable RunnerContainer activation sends no
second receipt. A checkpoint, elapsed time, or container lifecycle event is not
a completion receipt. Each completion stage makes one signed Web ownership
command that conditionally retires the exact attempt, releases only when native
settlement names its exact target. The Web HTTP boundary sends the best-effort
Temporal hint through Next `after` only for an updated completion, after the
response and outside the database transactions. Provider authorization does not
load this notification dependency or the legacy/upload recovery command helpers. The early callback retains its owner-routing
read, reducing the usual two-stage path from six Web requests to three. A known
future mailbox retry continuation skips the hint unless the invocation newly
committed an unserviced default or retention schedule. The hint retains its
two-second budget and exact opaque runtime attempt. Temporal may invalidate an
accepted-owner horizon only when that pointer matches; fresh reconciliation
facts choose the work mode. Legacy bodyless callbacks and pointerless
`runtime_recheck_requested` signals remain compatible during rollout. Neither
signal converts a persisted due wake into a repeating level-triggered signal.
Hint failure is non-fatal and is recovered by the existing accepted-attempt
recheck. Web completion consumers must converge before Worker activation;
the existing live protocol admission proves both command shapes through the
actual reader, while old Workers retain their separate commands.
Because an exact release changes Workflow command order, the
private consumer deploys first as a patch-introducing direct-Current cutover
with no prior or Ramping reader eligible. From the first possible signal until
both public producers are disabled and signal-bearing histories drain, that
consumer is a one-way rollback floor. Active, unsupported, error, and timeout
liveness outcomes preserve the fence; only explicit inactive or mismatch proof,
or exact successful completion, may enter the corresponding identity-safe
recovery or clear path.

The hosted Temporal hard-cut target is documented in
`agent-docs/references/hosted-temporal-orchestration.md`. That ADR is the
canonical target for replacing Vercel Workflow nudge handoff and Cloudflare
semantic scheduling with pointer-only Temporal orchestration while keeping web
as reconciliation-facts/status owner, Cloudflare as execution adapter, and
Murph runtime as the owner of Codex and business logic. Public-to-private
compatibility does not persist a per-release private SHA or tag. The trusted
public controller resolves private `main` through its repository-scoped GitHub
App token before dispatch, dispatches only the fixed private workflow at
`main`, accepts only the returned first-attempt run at the pre-resolved private
SHA and workflow identity, and re-reads private `main` before success. The
private protected job derives the live Current and Ramping reader SHAs and,
while the private standby guard remains, includes the active legacy Render
worker's exact live deploy revision. Final protected attestation re-reads that
reader set and fails on identity or routing drift before integration, replay,
canary, and deployment admission can succeed. The completed execution snapshot
and subagent prompt record is
`agent-docs/exec-plans/completed/TEMPORAL.md`.

## CLI Framework Notes

Automation compact inventory retains the record's current `updatedAt` alongside
its id and schedule. Use filtered compact inventory for discovery and complete
readback for instruction edits. The operator CLI continues to read the current
record before sparse edits; hosted model edits use the authenticated automation
tool and its mandatory inspected-version fence.

- `packages/cli` is built on incur. Model nested verbs with real mounted sub-CLIs such as `search -> query` and `query -> projection -> status|rebuild`; do not simulate nested commands with argv rewrites or positional action enums.
- Treat `murph` and `vault-cli` as different UX layers over the same command graph: `murph` is the single-active-vault product entrypoint, while `vault-cli` remains the raw explicit-vault contract for development, automation, and assistant/runtime integration.
- Treat output/discovery transport such as `--format`, `--json`, `--verbose`, `--schema`, `--llms`, `skills add`, and `--mcp` as incur-owned global behavior. Murph command docs should focus on domain semantics unless the repo intentionally constrains that surface.
- `VaultCliError.context` is the sole structured recovery metadata source for Murph-owned failures. A finite owner-written `publicPath` overrides an ordinary structural schema issue path; otherwise a bounded path made only of static field segments and non-negative occurrences may become field guidance. One pure, lazily loadable operator-config projection serves the CLI bridge. Escaped raw Zod errors still receive a fixed fieldless validation failure. Native Incur parse and outer validation failures use the framework's separate privacy-safe projection: they return `VALIDATION_ERROR` with fixed validation-stage guidance. Opted-in public schemas may expose only an owned top-level field name, and fixed config classifications expose only `config` plus missing-or-invalid state; private or unknown validation falls back to a generic `arguments` or `input` issue. The projection never echoes submitted tokens, values, nested paths, raw messages, or causes. Known errors may preserve only the fixed stages `validation`, `read`, `write`, `configuration`, `authorization`, `transport`, `response`, `filesystem`, `render`, `persistence`, `conflict`, and `integrity`; owner issues infer `validation` only when no explicit stage exists. Bounded messages and owner hints remain model-visible recovery evidence, and stable error codes survive when they match the closed identifier shape. The projector masks concrete home-directory and credential shapes instead of replacing ordinary diagnostic prose or every absolute path. Fixed filesystem failures retain stable categories and prerequisites; unexpected exceptions use `UNKNOWN` only when no stable code exists and use the generic message only when no useful bounded message exists. Failures before `serve()` use that same lazy projection when the caller requested machine output.
- Assistant run results, the legacy `lastError`, structured `lastFailure`, and emitted daemon-failure event derive from one bounded outward projection instead of publishing competing raw and projected outcomes.
- `food schedule` preflights the canonical core-owned generated scheduled-log slug and title before its first food or audit write; the core writer still revalidates both at persistence. Core and query validate stored scheduled-log frontmatter through the same contract schema and retain bounded issue code, static path, and reason so the CLI can distinguish submitted repair from a non-retryable stored-registry failure without reducing every failure to generic prose.
- Keep the root CLI default-exported from `packages/cli/src/index.ts` and keep `packages/cli/src/incur.generated.ts` aligned with command-topology changes so typed CTAs and generated skill metadata stay truthful.
- Source-only CLI checks are useful for triage, but repo acceptance still depends on the built CLI path because package tests execute `packages/cli/dist/bin.js`.

## Source Of Truth

- Routing and hard rules: `AGENTS.md`
- Durable docs index: `agent-docs/index.md`
- Detailed architecture summary: `docs/architecture.md`
- Hosted Temporal hard-cut ADR: `agent-docs/references/hosted-temporal-orchestration.md`
- Completed hosted Temporal migration plan: `agent-docs/exec-plans/completed/TEMPORAL.md`
- Frozen baseline contracts: `docs/contracts/*.md`

## Current Verification Posture

The hosted Web Prisma pool establishes UTC through PostgreSQL startup options
before handing out any connection. URL options retain their other settings but
cannot override this timestamp convention. This preserves Prisma timestamp
interpretation without extra query round trips or a schema migration.

The repository uses the current verification commands described in
`agent-docs/operations/verification-and-runtime.md`. Their dispatcher is local
by default and exposes one explicit, fail-closed, secret-free remote executor:
Crabbox's first-party static SSH provider for a dedicated macOS worker account.
The static lane validates explicit operator-local host, user, and port routing,
passes those facts only as Crabbox CLI arguments, derives one opaque lease id
per initiating worktree, and creates a unique remote directory for every
invocation. After admission, the dispatcher
materializes one process-owned immutable Git candidate over its original base
as detached `HEAD`, verifies and logs its tree id, and performs a full sync
from that candidate without requiring a source branch. Because Crabbox excludes
the local `.git` directory, the dispatcher also transports a bounded generated
object pack for the base objects absent from the candidate. The remote
entrypoint first proves native `tar` plus the production-compatible `zstd`
stdin compression/decompression contract, then rebuilds the detached base plus
staged candidate and verifies both tree ids before installing dependencies.
That entrypoint internally selects the `static-ssh` verification profile; the
root verifier admits composed acceptance only when it observes at least 10
logical CPUs and 24 GiB of physical memory. That capable plan starts three
two-worker package lanes, initially limits them to the three-worker CLI plus one
two-worker peer, and overlaps one-worker app pools plus fixture verification;
CLI terminal state retains the existing release and failure-propagation
contract. Smaller or memory-unobservable workers retain the serial two-process
fallback. Later checkout writes cannot change the run, while the dirty candidate
preserves implicit diff scope. A native macOS `lockf` descriptor inherited by
the verifier is the single remote-capacity owner until its exact child groups
exit. For that same finite lifetime, native `caffeinate` prevents idle system
sleep without changing a persistent power setting. The verifier then removes
only that run directory. The local artifact lock protects cooperating local
producers and candidate capture, not remote completion. The lane reuses the same
synthetic verification core and adds no daemon, coordinator, queue, scheduler,
shared checkout, or product state.

Ordinary Vitest output is contained beneath one marked process-owned temp root
that is removed at teardown and recovered conservatively after an abrupt stop.
The repository also has a fixed-version
release manifest that publishes four public packages while bundling private
workspace owners into the relevant tarballs, a local device-sync runtime with
service/http tests, and inbox/parser package tests that exercise runtime rebuild,
audio/video parser workers, parser-toolchain discovery, and parsed-pipeline
flows inside the local TypeScript workspace.

## Tracked Compact Table Response Cards

Compact table response cards reuse the existing outbox-owned immutable effect
and interactive Messages-extension balloon, with Linq's static layout retained
for recipients without the extension. A compact card is a bounded
presentation snapshot, never a mutable tracker: canonical workout events remain
the only workout authority, qualitative set annotations live on canonical set
notes, and an update is complete only after a successful workout re-read
followed by a new V6 native workout snapshot and V4 static fallback. Generic
compact tables continue to use V3.

Sleep envelope 8 uses the same bounded HTTPS fragment and queryless image path.
Linq sends sleep with `interactive:false` unless the per-invocation
`MURPH_NATIVE_SLEEP_CARD_ENABLED` flag is exactly `1`. The Worker derives that
boolean from `MURPH_NATIVE_SLEEP_CARD_MEMBER_IDS` and keeps the member list
out of runner containers and job payloads. Web renders the native default state,
Telegram uses an image and present-value table, and text recovery retains complete meaning.
The caption is only the wake date and notification fallback is value-free.
Deploy the Web reader first, then the runner. Any persisted sleep intent makes
the compatible reader/text renderer the rollback floor, including sent intents;
a forward producer disable must retain readers. Native delivery is limited to
the compatible-member allowlist until a separately approved old/new/no-extension/macOS compatibility decision.
Worker/runner version skew defaults to static; reverting this gate restores
static delivery without a Web, database, persisted-format, or protocol change.

The optional tracking reference is one exact canonical event ULID plus a
canonical UTC snapshot instant. That reference remains in semantic transcript
history so a later turn can reopen the workout without a second table store;
both presentation projections omit it before encoding the card URL. Linq
requires an HTTPS app-card URL, so V3 generic-table and V6 native-workout
envelopes use a bounded Base64URL fragment on the fixed canonical
`https://www.withmurph.ai/` origin. The fragment stays inside the immutable
message URL, is not sent to the Web origin by an HTTPS request, and is decoded
locally by the Messages extension. Recipients without that extension receive a
provider static layout whose `image_url` carries the authority-free V4 workout
envelope in the bounded queryless `/imessage/card/v1/:payload.png` path. The
stateless Web renderer accepts only strict V1-V6 and V8 presentation envelopes, reads
no database or remote service, logs no card values, and returns private
no-store/no-index headers. Linq uses that image as its static card fallback;
Telegram daily-nutrition Rich Messages reuse the same image inside their native
table-and-details presentation. This is a narrow presentation exception to the
fixed-URL rule: either URL may contain only the bounded values permitted by its
versioned delivery contract. V1-V4 carry private-direct presentation values;
V5 uses the identity-free public challenge projection, and V6 carries its
inline opaque-binding and bounded typed editable-set projection. None may
contain a member identity, canonical record reference, credential, tracking
reference, or other authority.
Generic V3 tables use compact grid typography and choose their one shared-header
grid solely from the exact intrinsic width of every admitted header and cell
track plus its gutters. Only genuinely overwide content uses repeated
full-width field labels; column count does not create a second layout authority.
The provider request rejects encoded URLs at 2,048 characters, while the
contract applies the tighter of the fragment and image-path bounds before
delivery. Generic compact-table provider chrome uses only the bounded title;
structured workouts add derived progress. Complete detail remains owned by the
semantic text renderer. V4 workout authoring and native decoding
admit up to 16 exercises and 16 sets per exercise, but those logical bounds do
not replace the measured fragment and image-path gates. A complete snapshot is
attempted first; a real encoded-envelope rejection recovers through complete
semantic text without truncating or rewriting the canonical workout. Nutrition
V1 and V2 cards use the same bounded fragment and image-path family without a
tracking field. The card remains offline, read-only presentation. For an active
V6 workout only, the
Messages extension may use the separately enrolled Messages-scoped credential,
renewing its 24-hour action bearer directly when needed, to submit a bounded
member action derived from the visible snapshot without the containing app
running. That closed action may rename an existing exercise while retaining its
original name as the optimistic coordinate for same-batch set edits; the
canonical workout owner applies the rename last in the same write and rejects
ambiguous resulting coordinates. The URL
still carries no identity, canonical id, credential, or authority, and all other
card kinds remain local presentation. This adds no mutable card state, card
database, background synchronization owner, queue, or model turn. V4 workout
cards already in transcripts remain readable but cannot open the direct editor.

## On-demand Gemini video analysis

`murph.analyze_video` is an explicit, turn-scoped assistant capability for one
video attached to a current or retained earlier message in the same conversation. It is offered in a private direct turn
or an authenticated Linq/Telegram group turn with accepted user-action input
when the Worker-held credential is configured. Any participant in an
authenticated group may explicitly request analysis of a video sent by any
participant in that same group conversation, including an earlier turn. The call
names the exact video message; current group-route authority, conversation identity,
and the frozen attachment record bind it to the active group before any bytes
are materialized or read. No requester/uploader identity comparison exists.
Unverified external groups continue to omit the tool.

An eligible turn may receive the schema before its accepted input has video
authority because the provider tool set freezes at turn start. Keeping the tool
available lets the first live-steered video be drained, frozen, and authorized
by the `beforeToolExecution` boundary in that same turn. Before provider execution,
the turn owner reads indexed conversation media candidates and freezes eligible video
metadata from the same source, account, thread, direct/group audience, and
optional session. Direct history also matches the participant; authenticated
group history allows other participants in that group. Unknown conversation
identity and future input provide no historical authority. Retired message text
grants no authority; unexpired image/video identity remains selectable through
its separate media window. The input store's rebuildable `state/input-media.json`
maps conversation hashes to input references and expiry bounds, keeping file
count constant as conversations grow. Exact canonical input records still
supply attachment authority.
An absent index is rebuilt once under the existing runtime write lock. Evidence
updates add candidates before writing canonical evidence under that same lock,
so a failed evidence write can leave only a harmless extra candidate. Retention
and conversation checks still apply to the canonical record before it is frozen.
The frozen record contains normalized raw path, byte count,
SHA-256, MIME type, message ref, and ordinal. Live steering freezes new input
before forwarding it. Existing attachment keys are never refreshed from
model-writable files. Historical references do not become current accepted
input or grant unrelated tool or delivery authority. At invocation,
Murph materializes the exact path, opens it without following the final
symlink, reads exactly the snapshotted byte count with an EOF probe, verifies
the digest and MP4/QuickTime/WebM signature, and only then permits external
egress.

The tool makes one inline legacy `generateContent` request to the fixed
`gemini-3.8-flash` model. Murph chooses one semantic sampling mode before
egress: omitted or `standard` maps to `videoMetadata.fps = 1`, while
`detailed_motion` maps to 5 FPS for rapid movement, exercise phases, quick
scene changes, or brief events. Both modes use medium thinking and new requests
omit an explicit output-token cap. The runtime owns the exact mapping; the
member and model cannot supply a raw FPS or provider setting. The request keeps
the 14 MiB raw-video cap, 90-second timeout, one-call ceiling, and no retry. It
creates no Gemini Files API object, upload lifecycle, queue, cache, or database
owner. The byte, response, and tool-result caps bound transport and memory;
video duration and provider-token consumption remain bounded by Gemini's fixed
model/request limits rather than a local duration or output-token probe.

The ceiling is per host turn, not an exactly-once receipt across a rare outer
hosted retry. If execution fails after Gemini accepts the request but before
Murph commits terminal delivery evidence, replaying the same accepted member
request may send the same clip to Gemini once more. The endpoint exposes no
Murph-usable idempotency key. V1 accepts that bounded at-least-once residual
instead of persisting provider prose or adding an analysis-effect state
machine; exact-once recovery would require a durable pre-egress receipt plus
cached-result or explicit recovery semantics and a separate retention review.
Within one host turn, including the in-memory group-draft reconsideration,
Murph binds the first completed Gemini tool result to its accepted message,
attachment ordinal, complete question, and sampling mode in the existing turn
state. An exact later repeat receives that result without new egress. A later
distinct request receives no Gemini call: its tool result keeps the earlier
result explicitly attributed to the earlier request and says the later request
was not analyzed. This prevents either a duplicate-call status from replacing
the first result or the first video's evidence from being presented as the
second video's answer. This adds no durable result owner or retry.
For completed turns, Codex owns every non-empty semantic reply. The runtime
does not classify, replace, or append to model wording. It retains the latest
structured video-tool fallback only for blank or no-reply recovery, including
the composed earlier-result attribution and later-request-not-analyzed status
from a distinct same-turn request. If the primary provider transport itself
fails after the tool result but before final assembly, the ordinary outer turn
retry remains the owner; v1 does not promote the fallback through
failed-attempt delivery state.

Hosted execution carries only the Gemini sentinel in the runner. The exact
Google host, model path, method, JSON shape, MIME set, sampling profile,
thinking level, request/response limits, and manual redirect posture are
revalidated by the Cloudflare egress interceptor before the Worker substitutes
its credential. During the model rollout compatibility window, that reader also
admits the exact previous `gemini-3.7-flash` path with either current request
profile or the previously deployed 1 FPS, low-thinking, 1,800-output-token
profile from an older warm runner. The capped profile remains invalid on the
3.8 path. Usage records retain the model derived from the admitted path. New
runners emit only the 3.8 path and current profiles; remove the 3.7 reader only
after warm runners and the rollback floor have advanced.
The narrow raw HTTP owner is intentional: the Google SDK does not expose the
request-scoped fetch injection required by Murph's identity-bound provider
boundary, while the current Interactions API cannot explicitly set video FPS.
Successful upstream calls record only bounded token counters and provider
metadata through the existing usage ledger. Video bytes, prompts, paths, and
Gemini response text never enter operational logs, usage rows, diagnostics, or
derived vault artifacts. The bounded, one-way-framed tool result may enter the
authorized assistant transcript like other tool output.

Hosted inbox videos use a 30-day media-byte retention window, while inbox
images use 90 days and audio keeps 14 days. Existing media references keep their
previously recorded deadlines. Message text, transcripts, derived evidence, and
quoted content still retire after 30 days. Media-bearing input records preserve
only attachment identity and conversation metadata through their media windows;
runtime residue cleanup does not remove a live media reference. Late attachment
projection cannot restore retired text. The read-only `conversation_attachments`
tool lists up to 20 dated, frozen same-conversation references per page, without
loading bytes or returning earlier message content. A selected image uses the
existing image materializer and integrity checks before `view_image`; a selected
video uses `analyze_video`. Expired or unavailable selections provide a resend
or reselection route. Listing metadata is not proof that bytes still exist.
Encrypted workspace snapshots
externalize image/video bytes through owner-scoped hosted media references
before excluding them from the archive, and hosted canonical write receipts omit
matching image/video raw payload artifacts only when the same durable raw-write
receipt carries their media identity, explicit image/video kind, and lifetime.
For an inbox capture write, the appended capture supplies the attachment candidates.
Earlier event revisions can preserve those files by raw path. Resolving that lifetime
requires no typed event inventory or publication of unrelated media.
Original MIME is descriptive metadata and may be generic or absent at ingress;
receipt publication and recovery use the catalogue's explicit kind. Canonical
event writes that retain existing media by reference also publish preservation
before acknowledgement and carry the affected lifetime in a payload-free raw
receipt action. Plain event writes without media references need no media
publication. Receipt recovery reconstructs the catalogue entry without fetching
media. Ordinary canonical captures remain
nonexpiring while their holder exists; only captures identified by core's
generated-image provenance predicate receive the generated-media TTL. The runner
atomically records terminal retirement before deleting R2 bytes. Its existing
media row retains the deletion obligation until purge succeeds, and a revision
check preserves that obligation if a late upload races deletion. Retired
identities cannot be registered as live again. Schema version 19 is the semantic
rollback floor for this ordering.
The existing atomic inbox-retention pass expires unprotected media and preserves
retention descriptors. Explicit canonical event raw references retain their
separately authorized lifecycle. Already-expired or previously snapshot-excluded
clips cannot be recovered by this change. Deploy the current runner bundle
before relying on retained media: an older runner can still discard it on its
next cleanup or checkpoint. Verify a video checkpoint and subsequent
cold-restored follow-up after runner convergence.

## Scheduled assistant tool authority

Ordinary canonical `automation-cron` turns reuse the hosted invocation authority
already carried by the scheduler. Assistant Engine accepts that authority only
when the automation id and occurrence timestamp exactly match
`scheduledOccurrenceAt`. The resulting invocation scope is one of two typed
variants: a real accepted assistant input or an exact automation occurrence. An
occurrence is authority in its own right and is never represented as a message.

Native polls on Linq and Telegram accept either the existing accepted-input
envelope or a strict automation-occurrence envelope with a host-bound channel
and target. The target comes from cron's authorized delivery input, including
direct Linq route replacement. Web rechecks runtime ownership, active access,
and exact current route authority. Scheduled Linq polls require observed
iMessage service from the existing chat-health projection; create and vote
also apply the existing egress policy. Scheduled Telegram polls reuse the
notification-route authority owner. Create replay uses one receipt per member
and automation occurrence; accepted-input receipt identities stay unchanged.
Deploy Web's accepting consumer before the runtime producer. Poll-only scheduled
turns can finish with structured skip and consume the occurrence without another
text delivery.

Response cards, private Clinical Records connect links, route-eligible
style/personalization, and synchronous image generation may use that exact
occurrence authority. Synchronous image generation is exposed only when the
resolved delivery adapter supports `vault_image`; scheduled email remains text-only
instead of generating media that delivery would discard. Their existing owners
remain unchanged: Web owns Clinical Records intents and durable personalization
writes. A Clinical Records occurrence
returns one stable authenticated launcher; the browser creates the short-lived intent
only after current human navigation, stages its claim in the existing private history
state, and can retry a transient intent-creation failure. Its deterministic scheduled
callback permits one bounded replay on retryable transport failure, and the turn-local
memo clears only the exact rejected request so a later tool invocation may retry.
Message-authorized claim creation receives no automatic transport replay.
Personalization writes append
only the sparse fields that Web approves under the field-local `(occurredAt, source
causal sequence)` order. The runtime applies those approved writes in their preference
event append order, so delayed source callbacks cannot reorder canonical vault state.
An exact provider tool-call id distinguishes multiple commands from one accepted input
or scheduled occurrence without becoming authority. Ordinary product feedback and
verified-private support escalation remain accepted-message capabilities; scheduled
turns create neither a feedback candidate nor a delivery-linked feedback obligation.
Chat image generation and reference edits use `gpt-image-2.6-flare`; recap
file output uses `gpt-image-2.6-sunburst` for editing precision. The caller passes
the model explicitly to the OpenAI Images API and records that model in usage
and provenance. Recap egress permits both models during runner convergence and
the same sixteen-reference limit as the image tool. Exact-reply provenance and
retained delivery evidence recognize current captures and persisted `gpt-image-2` / `gpt-image-2.5-flare`
captures. Hosted usage accepts all four models at the documented shared image
token rates; deploy the Web usage reader before runners begin emitting GPT Image
2.6 records. Keep the 2.6-compatible reader when rolling back the model default.
Background image completion and its physical-note continuation remain bound to a
real accepted message because they must return through that durable message route.
The trusted completion keeps the foreground dynamic-tool contract so it resumes
the same native provider thread, but provider continuity is not effect authority.
An engine-owned turn-local restriction hides accepted-input capabilities and
permits only the completion's exact hash-bound media attachment, no reply, or the
existing exact-origin physical-note continuation until a later accepted foreground
input becomes current. Exactly one trusted completion retains that restriction when
the frozen batch also contains later same-route conversation input; compound batching
does not erase generated-image provenance. That later input may use the retained
`raw/captures/**` ref through an independently authorized action such as the existing
group-avatar path.
A separately exposed physical-note recovery action is accepted-message-only and
does not depend on image completion. It authorizes one Web-owned provider metadata
reconciliation for the oldest unresolved guard, never a provider create or recall.
Web first claims the exact accepted assistant input in a durable recovery row
under the member lock and binds it to a versioned fingerprint of the normalized
target kind and reference, including the explicit no-target case, plus that
selected guard. Reusing the accepted input with a different target selector
fails closed as unconfirmed under the same lock without a provider read or
state transition. A completed exact-selector replay
returns the stored bounded response without another provider read or transition;
an interrupted pre-terminal claim remains unconfirmed and fails closed. When
provider evidence permits a terminal result, Web commits the note transition,
paid-usage settlement, blocker narrowing, remaining-guard fact, and stored
recovery response in the same member-locked transaction. A result-write failure
therefore rolls back every terminal mutation and leaves the same note eligible
for a new accepted recovery input. Thus a restarted
assistant turn cannot use one accepted request to advance a second guard, and a
new accepted input is required for each additional reconciliation.
Direct and authenticated-group authority is rechecked at the Web boundary; recent
absence and indeterminate evidence remain pending, while only aged proven absence
can clear the guard. Web returns the checked guard's outcome separately from a
derived remaining-unresolved fact, so clearing one legacy guard cannot be reported
as an indeterminate check merely because another independent guard still blocks.
Native provider resume is only the fast path: the transcript owner also commits a
bounded runtime-authored provenance marker for every trusted ready generated-image
completion. An attached image retains its actual response ordinal; a completion
that attaches nothing uses the completion turn's response ordinal so provider
continuity cannot make a markerless generated capture look ordinary. When route
support or a contract fingerprint prevents resume, planning restores that marker as
provenance-only history. A native reply or later generated-ref action is eligible
only after the outbox matches the same turn, ref, hash, media type, and byte size;
neither the marker nor the reply relationship grants delivery or mutation authority.
If bounded transcript retention has removed the marker, the existing generated-capture
lookup may recover only the generated-origin classification; eligibility still
requires a singleton same-session outbox intent for that exact ref with accepted
physical-delivery evidence. Missing or conflicting evidence fails closed, while a
reference absent from a retained marker, the current completion restriction, and the
generated-capture lookup keeps the ordinary capture path.
Multi-message provider deliveries persist one true-only fact on the exact
physical effect that carried the intent media. That additive fact lives below a
strict outbox schema boundary, so the first writer also establishes hosted
runner state schema version 16 before any runner invocation. A version-15
Worker rejects that Durable Object state during construction and cannot start a
runner that would quarantine the newer outbox record. Version 16 is therefore a
hard Cloudflare/runner rollback floor after deployment; recovery uses a forward
fix on version 16 or newer.
Ephemeral progress updates remain unavailable because queue-only background turns
have no waiting audience and cannot durably order a progress send before the final
reply. No scheduler-specific service, persisted authority row, queue, or second
continuation lifecycle is introduced. Occurrence-derived hashes are retry keys
only; they are never accepted-input identities.

Hosted Stripe effect ownership uses an explicit expand boundary before any
short-database claim writer ships. Nullable scalar claim fields live on the
existing member and Family billing-reference owners. The compatibility release
does not write those fields; it reads them only after the existing member-row
authority locks and rejects legacy direct billing, Family billing/relationship,
sponsored-cleanup, and account-deletion mutations while a later owner holds an
opaque claim. This release must converge and drain before the first claim writer
deploys, after which it is the Web rollback floor. The operational sequence and
removal condition are defined in
`agent-docs/operations/stripe-effect-compatibility-cutover.md`.

### Fitbit / Google Health source replacement

Fitbit and Google Health are ordinary, distinct Junction source authorities inside one connection. Importers retain source-specific canonical facts and accepted source/resource receipts; the existing wearable, metric, and board readers select or partition overlapping facts. Web presents one Fitbit / Pixel Watch card while storing truthful `fitbit` and `google_health` rows. Google Health imports as soon as its source is connected. Web owns the existing lock and exactly-once attempt to revoke active Fitbit after Google Health authorization; the hosted runner owns bounded retry and source-epoch checks. A Fitbit import prepared before revocation may finish afterward, but terminal source authority prevents later Fitbit provider pulls and cannot be resurrected by runner projection. There is no migration coverage fence, resource-parity gate, or additional backfill requirement.

## Feedback diagnostic tasks

Web owns feedback and its nullable member linkage. A private-chat moderation
review stores a fixed category and the callback-bound person account. Operators
can use the exact review row to locate that account in Ops usage for a human
suspension decision. Digest section numbers are local to a single email.

The Ops-authenticated
`/api/ops/feedback` endpoint lists product-only summaries, accepts a feedback id,
a bounded question and an idempotency key, and lists associated diagnostic
results. GET without `feedbackId` lists feedback; GET with it lists tasks;
`after` follows the returned cursor. POST resolves the target only from existing
feedback linkage and rechecks it inside task admission. Unlinked feedback
cannot select a private workspace. Responses never include member linkage.

The nullable operator-task feedback relation reuses mailbox dispatch, retry,
status, encryption and two-day result retention. Web prepare selects the
feedback diagnostic profile; the read-only engine composes de-identification
instructions above untrusted evidence, and Web sanitizes the answer before
encrypted persistence. Reads expose only sanitized answers and their expiry.
Local investigation consumers use existing Ops authentication; this endpoint
adds no machine credential, cron, worker or automatic repository mutation.

`scripts/ops-feedback` is the local agent client. It reuses the existing
Playwright browser dependency and an owner-only, machine-local browser profile
outside the repository. Interactive login uses normal Ops sign-in; later calls
share that browser session without extracting cookies. Requests pin the canonical
production origin, reject redirects, and require explicit idempotency keys.
The client owns no task state or automatic retries.

Diagnostics use Sol on OpenAI, and operator messages use an invocation-only Sol
provider override without changing member preferences. Both attach the exact
operator-task id to usage. Web verifies the same-member task and occurrence
window before marking allowance cost zero; provider pricing remains in the
usage snapshot. The member allowance/credit ledger receives no operator debit.
Existing provider admission still applies when member capacity is exhausted.
Deploy the additive database migration and Web accounting before the runtime
producer; mixed older runtimes do not carry the funding identity. This is a
forward fix, not historical usage reclassification.

### Companion app presence

Bearer-authenticated companion heartbeats record last contact and last foreground
contact on HostedMember. The private device tool and consented group diagnostics
read these observations to help explain sync status; contact never proves Health
permissions, successful ingestion, or continuous app execution.
See [companion presence](agent-docs/references/companion-presence.md).

## Vault display-name projection and actions

Browser Vault replicas and their core shard carry optional `displayName` beside
`demographics`. The hosted runtime uses `readProjectableProfileName`, including
canonical memory and its narrow legacy `bank/profile.md` fallback. A missing or
failed name read omits the field without failing the replica. The resolved name
participates in every hosted source digest check. Adding its digest segment
invalidates older source hashes on the next refresh before the skip decision;
projection generation remains 18. Older parsers copy known fields and ignore it.

`display-name.set` V1 carries `displayName` validated by
`memoryDisplayNameSchema`. The existing encrypted member-action mailbox calls
core `setMemoryDisplayName`; its locked `changed` result selects `applied` or
`unchanged`. It uses the same silent no-op mailbox effect as demographics,
without a model turn or a new dispatch event. Deploy this consumer before the
Web producer; keep it while accepted actions can remain queued or restored.

## Progress contract and storage

`apps/web/src/lib/game/progress/contract.ts` owns the additive Progress wire
types and request parsers. Routes parse once; persistence accepts typed input.
The response schemas also decode the synthetic board fixtures; stored sealed
JSON is authenticated and decoded without revalidation. The games reader and
four BE1 routes compose these primitives; health/friends and media/maps retain
their separate lane owners.

Progress persists awards, measure choices, picture and share ownership, and task
inference. The following classification covers every column of exactly
`GameProgressAward`, `GameProgressMeasure`, `GameProgressPic` and
`GameProgressTaskMeasure`, plus `GameProgressShare`, `GameProgressSharePhoto`,
`GamePlaceArt` and `GamePlaceArtBudget`.

| Table | Encrypted content | Keyed lookup | Approved operational metadata |
| --- | --- | --- | --- |
| `game_progress_award` | `data_encrypted`: candidate key, kind, measure, subject, crossing day and numeric/content facts | `lookup`: member-bound award identity | `member_id`: owner FK; `subject_member_id`: nullable friend FK; `earned_on`: local calendar date for ordering; `created_at`: insertion order; `seen_at`: drawer acknowledgement |
| `game_progress_measure` | `state_encrypted`: goal, latest checked found goal, frozen route legs/geometry/towns, per-day amount, frozen baseline, health settlement receipt | `lookup`: member-bound measure identity | `member_id`: owner FK; `updated_at`: mutation time |
| `game_progress_pic` | `meta_encrypted`: measure identity | None | `id`: client UUID; `member_id`: owner FK; `storage_key`: random exclusive Progress object identity; `taken_at`: capture ordering; `staging_since`: outstanding upload reservation time; `retired_at`: permanent retirement time |
| `game_progress_task_measure` | `measure_encrypted`: inferred name, quantity and unit | `lookup`: member-bound normalized task text plus check-in kind | `member_id`: owner FK; `created_at`: insertion time |
| `game_progress_share` | None in the row; new generated JPEGs live in private Cloudflare Images | `award_lookup`: existing member-bound award identity | `storage_key`: random attempt primary key and legacy Progress locator; `image_key`: nullable unique private Images key; `member_id`: owner FK; `status`: generating, ready, failed or retired; `created_at`: admission time, also the public attempt id (base 36); `failure_code`: nullable generation_failed, timeout or refused |
| `game_progress_share_photo` | None in the row; new prepared medal photos live in private Cloudflare Images | None | `storage_key`: random copy primary key and legacy Progress locator; `image_key`: nullable unique private Images key; `member_id`: owner FK; `status`: pending, current or retired; `created_at`: pick time |
| `game_place_art` | None. Shared posters and base maps live in private Cloudflare Images. `story_json` holds postcard text. Legacy rows hold JPEG or UTF-8 JSON in `bytes`. | None | `key` is `poster:v1:<place id>`, `story:v1:<place id>` or `map:v1:<size>:<geometry hash>`. `kind` selects poster, story or map. `image_key` identifies the private Images object. `status` is making, ready or failed. `attempts` counts up to three charged claims and is the claim's generation. `started_at` and `ready_at` record claim and completion time. A failure sets `failure_code` to generation_failed, timeout, refused or drifted. |
| `game_place_art_budget` | None | None | `day`: UTC date; `attempts`: image attempts that day, by game art and Health wins run paintings |

Posters use a public Mapbox place name (`types=place`) and its place ID. Game
route paintings use satellite imagery for legs of 50 km or more. The server
draws the member's line on the painting per request. The shared JPEGs omit
route overlays and member details, so everyone requesting a key can reuse its
painting. Members' route legs keep each town's place ID and name inside sealed
`state_encrypted`. A ready version has immutable content. The place-art module stages each generated
JPEG under a fresh exclusive key owned by `shared:place-art`. Only the matching
attempt can publish the key while the row is making. A losing attempt purges its
staged key best effort. The authenticated art route returns a five-minute signed
link with private, no-store caching. The map compositor reads the signed photo
rendition through `readArtBytes` before drawing the member's line. Both readers
accept legacy JPEG bytes until Ops verifies each copy and swaps its locator. Image claims reserve a unit
from the UTC day's shared budget, which Health wins run paintings also spend.
Each Health wins run painting belongs to its post and uses the painting attachment described with Health wins posts.

Each share row is one picture attempt, keyed by its storage key, with the
member/award foreign key. Change photo adds an attempt for the same award; the
drawer shows the newest attempt unless it failed or ran out of time while an
older picture is ready. Publishing a replacement retires the award's older ready
attempt in the same transaction. Every attempt row stays for the quota and
cleanup. Indexes cover member/admission time and member/award/admission time.

The medal photo is a copy, not a game media reference: `game_progress_share_photo`
owns each prepared JPEG copy, written `pending` under the member fence before the
store write, swapped to `current` (retiring the member's other copies) after it,
and forgotten only after its object is purged, so a failed purge replays on the
next pick, Turn off or account deletion. Pictures start from the current copy, so
start reads no game media and runs no image preparation. Profile photo changes
leave both the copy and admitted shares alone. New picks and generated pictures use exclusive Images keys.
Cloudflare stores and resizes the images and can read them. Both GETs check
owner access and consent before signing a link valid for up to five minutes,
then recheck selection and consent before answering. Generation and export read
the signed photo rendition. Legacy JPEGs remain readable under their original
table and storage-key AAD until migration verifies signed delivery, elects the
new key on the live row, and purges the old object. Retirement purges both stores.
An interrupted stage without an elected key is covered by the creator sweep
at account deletion.

`feature.progress-share-images` is a revocable scope in the existing legal
consent owner, referencing the current Privacy, Consumer Health Data Notice and
Health AI Safety Disclosure. Its member/event IDs, scope, status, action, fixed
`ios-progress-share` source, decision timestamps and grant event link are approved
operational consent metadata. Document versions and `metadata_json.disclosureVersion`
(1) are approved public disclosure metadata. No image, award, prompt, health value,
provider response or free-form reason is stored in those fields. This classification
covers the new values in `HostedConsentGrant` and `HostedConsentEvent` only.

The Progress consent operation holds the existing member lock and commits the
legal decision and share retirement together. First denial records a declined
event without fabricating a grant. Identical decisions add no audit event; a
repeated denial still purges retained keys. The existing Web Privacy revoke route
uses this owner; the generic accept route cannot grant this separate disclosure.
Denial also retires every medal photo copy and purges it after commit.
Regrant never revives a retired share. Progress picture deletion has no share
coupling. Account suspension fences new work before
share cleanup, medal photo cleanup, picture cleanup and row/key cascades, in that order. Failures block
successful deletion and retain cleanup identities. Each share collection reads
at most 10,001 keys, rejects more than 10,000 before effects, and purges serially
outside transactions.

Account export includes every attempt's metadata and ready JPEG through the
existing passkey-approved Settings export. It reads at most 10,001 rows, rejects
overflow before effects, and opens pictures serially with session
and status rechecks. No source key or prompt is exported; plaintext buffers are
cleared. The full export contract and maximum query counts live in
`docs/hosted-account-data-deletion-export.md`.

Deploy the nullable image keys and ship the iOS signed-image loader before
Web starts writing medal images to Cloudflare Images. The first new write is
the rollback boundary for Web. After deployment the member-scoped Ops image
migration converts existing medal images and replays legacy object purges.

Share drawers read one exact stored owner award; they never settle, recompute
health or query games. Rungs and the current route carry nullable `shareAwardId`;
each completed route carries its actual stored award ID. Earned dates and
identities survive corrections and route rollover. Friend awards, numerical
health wins, streaks and unearned goals do not enter this share surface.

The bearer-only `GET/POST /api/game/v1/progress/shares/:awardId`, image GET and
`GET/PUT /api/game/v1/progress/share-consent` routes parse once and use private,
no-store responses. POST accepts no body. The native consent operation accepts
only allow/deny with disclosure version 1 and uses the same atomic owner as Web
withdrawal. The share view contains server copy, the existing MedalFace and one
strict needs_photo/medal/available/later/generating/photo presentation. No recorded
choice allows pictures; an explicit denial turns them off. The consent GET uses
the same reader as share admission and returns only `{ decision: "allowed" | "denied" }`,
matching PUT, for the native Privacy choice. It reads one grant and, only if absent,
one latest decision event, with no writes or provider calls. No consent question
is part of the drawer. Missing profile photos use the existing profile upload. Failure, refusal,
retirement and the fixed timeout present the medal; no failed wire state exists.

Share card values use full exercise counts from the frozen award threshold and
saved noun, plain miles/km in reader units, whole sleep hours, and whole exercise
minutes (hours from ten hours). Opaque measures retain medal-only copy and the
medal's plain amount. Context still describes the landmark height or journey.
The card boundary converts apostrophes in its four text fields to U+2019.
Share and medal faces use the same rung drawing id (the app adds the `time-`
asset prefix from the medal kind); found goals retain a generic medal. No new state is persisted.

Admission returns an existing row before budgets or source preparation. Otherwise
it reads the GameProfile photo through the existing game media store, orients
and strips metadata outside locks, then rechecks that photo key under the member
fence. Neither a missing profile photo nor unreadable bytes spends an attempt. One
31-row rolling-window read limits admission to five attempts per 24 hours,
thirty per 30 days and one unexpired generation. Failed and retired attempts
still count. GET and POST read the same window for an award with no row, so a
limit is the `later` presentation with a bounded availableAt (when POST next
admits) on both, before any source read; nothing presents `available` that POST
would refuse. A pre-admission source failure returns a sanitized 503 without a
row or quota use. Losing prepared buffers are cleared. No attempt is restarted
or regenerated.

Only the insertion winner schedules Next after(), with its own secure-box unwrap
scope and prepared in-memory reference. The Node route declares maxDuration 300.
One Web OpenAI images.edit call uses gpt-image-2.6-flare, one generic-named JPEG
reference, medium quality, 1024x1536 and JPEG compression 90. SDK retries and
logging are off. After admission, generation reads height and weight once through
the existing Companion replica loader and latest-valid body helper, outside
transactions and under Browser Vault health authority. The saved height and
weight, however old, are sent to OpenAI in the prompt framing, as whole feet and inches with centimeters and whole pounds with
kilograms, so the picture keeps their real body. Either may be missing alone.
Missing values or a failed read leave the prompt without them; share authority
is rechecked before provider dispatch. Height and weight are never added to
card or Messages text, persisted in share metadata, or logged. The operation owns a 240-second deadline from admission,
independent of client disconnect. Output is decoded and encoded once at quality
90, stripped of metadata and rejected above 2 MiB; no quality retry is made.
The existing store enforces the 3 MiB envelope bound.

Native session/account authority and the Privacy choice are checked
at admission, before provider dispatch, before staging and at ready commit.
The existing explicit-withdrawal health consent policy blocks all photo effects
and reads after launch health permission is revoked; missing historical grants
retain the owner's existing compatibility policy. Steps/Sleep additionally use
Browser Vault authority for card and image reads, even for cached pictures.
Only a generating row before its deadline can become ready. Permanent tombstones
beat late staging. Failure stores a closed code, purges the reserved key and
clears reference/output buffers. Cleanup errors remain visible and retain the
row/key. An expired generating row reads as a medal without a GET mutation.
Image GET checks authority before retrieval and after decryption, returns JPEG
bytes with nosniff, and clears decrypted bytes after the response copy.

Source preparation, KMS, OpenAI and storage effects stay outside database
transactions. Domain reads are serial: one award, at most four selection queries,
one profile-key recheck, then at most eight admission queries including the
bounded budget and insertion. Each generation authority phase adds at most five
domain queries; ready publication adds one conditional update. Existing native,
health and crypto owners retain their own bounded queries; only one pooled
transaction is active at a time. No collection fanout or external work occurs
under a lock. There is at most one image provider call and output stage per
admitted attempt.

Copy and prompts derive activity only from the saved measure identity: registry
label or normalized custom activity name. Opaque hashed activities are medal
only. Task prose and saved display nouns never enter either output. Scene facts
come from the checked bank/frozen found target; a route sends only its saved
destination label. No member identifier, award date, total, source URL, friend
content, route coordinates or token is sent. The only scene-specific branches
are the approved Mont Blanc summit and sleeping godwit. Share heights use full
digits and target height, not a repetition count; planks retain the approved
"You've planked longer than this moment lasted." wording even at equality. The plank pose specifies flat
forearms, elbows under shoulders and a straight body. Walking card copy and
distances omit "about". Loading is native-only;
there are no streamed partial images. iOS owns rendering and native
sharing and must ship after the deployed, drained PR A floor and PR B producer.

Every owner FK cascades from `HostedMember`. Award subjects also cascade, so
deleting a friend removes awards about that friend without deleting unrelated
awards. Task inference cannot arrive after its owner is deleted. Pictures have
a unique random storage key, never a shared content hash; BE3 owns sealed bytes,
retirement and account-deletion object cleanup. These rows live in Postgres,
outside workspace snapshots, for the member's lifetime. Retired picture rows
remain until account deletion. There is no recurring backfill or expiry sweep.

`crypto.ts` reuses secure-box's member-private-field lane with `game-progress`
scope/purpose, owner key, table, row and field AAD. Batch sealing unwraps one
owner root; batch opening uses the existing root batch reader. The keyed lookup
uses `createHostedOpaqueIdentifier` and JSON-framed owner/value parts under
separate Progress award, measure and task purposes. No content is logged.

The games award envelope seals facts, not rendered text: `data.value`, `unit`,
`noun`, `rung`, `page` and `evaluator`; route awards also seal `from`, `to`,
`distanceM` and `startTotal`. A rung seals its earned threshold `at` and either
`target.{kind,id}` for the bank or `target.found` for the complete checked found
definition. All are private content: even public landmark text identifies an
owner's accomplishment when attached to an award. Reader units never enter
settlement or award identity. The evaluator version is evidence, never part of
its key. Health/friend award content remains with its lane owner.
The inference envelope contains only `{quantity, unit, name}`; task words stay
in their existing sealed game owner. The keyed cache input is NFKC-normalized,
trimmed, whitespace-collapsed, lowercase text plus check-in kind. Member identity
is included by the keyed lookup owner. The internal goal is `{rungId}`, `{route}`
or `{found}`; the public pick still accepts only a bank/found id or two route
places. The latest lookup occupies one `found` slot. Every found field (`id`,
`kind`, `name`, `short`, `tagline`, `at`, `where`, `blurb`, `sourceUrl`) is sealed
private content in cache, selected goal and earned award. Heights normalize once
to feet; durations use seconds. The found id hashes kind, normalized name and
location, canonical value and cited URL; prose and reader units are excluded.
It remains inside the existing member-keyed state/award owners. `perDay` stays
sealed; no plaintext activity identity or amount is added.

The request parser admits integer `perDay` values from 1 through 10,000.
The inference provider boundary caps positive quantities at 10,000 while
preserving fractional units. Typed rep counts already have a safe-integer
bound; the route-summary boundary also caps `distanceM` at
`Number.MAX_SAFE_INTEGER`, preserving fractional and long-distance posts.
These bounds keep each entry's amount finite. Reducers do not validate the
same input again.

`patchMeasureState` is the sole writer of `state_encrypted`: one exact read,
open and shallow field merge, then seal outside the transaction. Its short
transaction rechecks caller authority and writes only against the observed
ciphertext; first creation uses the composite unique key. A loser throws
`GAME_PROGRESS_STATE_CONFLICT` (503, retryable); it does not retry. Patches replace
whole fields, including the legs array. A computed patch runs against that same
observed state, so route rollover cannot overwrite a newer legs array from a
separate caller read. Found picks check the requested id and measure kind in
this transform and copy the complete definition into the goal. Replacing the
lookup slot cannot change an already selected goal or earned award. BE2 must only propose a baseline while
it is absent and include current health authority in the transaction callback.

All three mutation helpers require `beforeMutationTx`: route owners pass the
existing native-session assertion, plus current health/share authority when
applicable. It runs after crypto preparation and inside the committing
transaction, with no external work. This required callback is the refinement
of the locked plan's abbreviated persistence signatures.

`settleAwards` uses the reader's profile time zone when supplied, seals missing candidates, then
performs one `createMany` with `skipDuplicates` in one transaction. Its only
later mutation is `seen_at`; a corrected total cannot revoke or rewrite an
award. Awards strictly older than seven member-local calendar days at insertion
start seen. `readAwards` opens a single owner-scoped ordered result, newest by
`(earned_on, created_at, lookup)` descending. Running medals retain independent game crossing evidence. If vault runs reached
the threshold first, the encrypted `gameEarnedOn` date supplies the crossing
visible without health access. An existing health-tagged medal gains this proof
under the member fence while retaining its ID, earned date and acknowledgement.
View owners filter health awards under live authority before choosing one gold medal. Moment ids resolve to
award ids at the view owner; `markAwardsSeen` updates only those owner-bound,
unseen rows and preserves the first acknowledgement time.

The input readers in BE1/BE2 read every game and entry. Persistence adds no
per-item queries or transactions. Award reads deliberately have no pagination
or materialized totals, per the locked plan. The award sort index serves the
Medals page, the subject index serves cascading deletion, the picture index
serves owner/live/capture-order reads, and measure/task reads use composite keys.

`series.ts` loads every game and own entry, and opens their task words and
typed reps/route payloads in one batch. It
loads task classifications and measure state in two owner-scoped batch reads.
Typed entries emit their own measure immediately; untyped entries use the day's
terms revision and the seat override or group default. Retakes contribute once;
withdrawn, incomplete and excuse entries contribute nothing. Unresolved entries
are pending days; the games read settles no awards until all credited tasks have
classifications, while still scheduling inference. A per-day choice applies to all
completed history. The task lookup connects its original days ID to the current
measure for picture pins, upload retries and navigation from earned day medals.

`game-days.ts` owns credited game dates: each game's frozen clock, join,
departure, settlement and end bound its contributions. Void games end at their
canonical cancellation event or the latest player's departure that voided a
two-player group. Event times receive the game's dev-clock offset; player
departure times already use that clock. The terminal day's completed post
remains history. The separate pair-board current-run contract continues through
`game/board-streak.ts`; Progress has no streak payload, page, face or evaluator.
Total days posted remain an ordinary measure.

`achievements.ts` holds the round-total and ladder evaluators used by
`registry.ts`, alongside route-leg evaluation. Round and ladder candidates use
the first cumulative crossing date; all rungs crossed together are inserted.
Game-duration rounds begin at ten, fifteen and thirty minutes,
then one, two and five hours per decade. Existing hour awards remain valid.
Wearable Sleep keeps its existing hour rounds. Totals medals group by exercise,
largest amount first regardless of saved earned dates. The first total
medal's `open.measureId` identifies the exercise for its title coin; an exercise
with no total medal uses its projection. Shelf picks use that same order, and
the largest total gets the gold face when that group owns the newest award.
No new persisted fields are introduced.

Retired awards are the explicit exception to append-only retention: streaks,
hours-slept totals and anything VO2 max (Progress Health no longer has VO2).
`retiredAward` in `awards.ts` names them; `readAwards` skips them until
`apps/web/scripts/migrations/remove-retired-progress-awards.ts` has deleted them,
then that filter goes. The script opens at most 100 sealed awards at a time,
deletes only authenticated retired rows, and advances by the owner/lookup key
even when the last row was deleted. It is idempotent. Run it in the hosted
environment with the existing database and crypto configuration after the
backend that stops writing them is live; never locally against production. The
hosted command is
`NODE_OPTIONS=--conditions=react-server pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/migrations/remove-retired-progress-awards.ts`.
Check that a second pass deletes zero rows. Other awards, their earned dates and
acknowledgement timestamps are unchanged.

The reader preserves measures with saved ladder or route awards even when their final
contribution is removed; their total becomes zero and their goals stay editable.
`view.ts` takes passed rungs from stored awards, filters health-derived awards
under current Postgres browser-vault authority, then chooses gold and moments.
Moments group unseen awards by earned date; the seen route resolves their ids
to owner-bound rows. The four routes return private, non-cacheable responses.

`format.ts` owns the exported number and amount formatters for all lanes.
Progress handlers read `X-Murph-Client-Units` once with `clientUnits` and pass
`us`, `uk` or `metric` explicitly to text builders; missing/unknown means `us`.
Distance is miles for US/UK and kilometers for metric; height is feet for US
and meters for UK/metric. Metric bank prose uses `blurb_metric` where present;
UK retains imperial prose. Award renderers resolve bank references by `(kind,id)`
or use the complete stored found definition. The same one-mile award therefore
reads `1.6 km` to a metric reader without earning a different award.
Hero totals and named-place heights/distances use full digits with thousands
separators. Other small labels, including to-go amounts, compact from 10,000,
with one decimal below 100,000. Signed friend gaps can compact from 1,000. Distances use
whole numbers from ten displayed units and one decimal below. Projections include an
explicit nullable `on` date; without a live game or recent pace they retain
the next round number with a dateless label. Route-map projections stay null.
Moment `title` and nullable `line` are response-only words derived from the
shown awards; shelf titles and details remain the medal's own. Grouped
moments describe an earned day, without inventing a post or time of day.

Prizes reads the profile, games, entries, task cache, awards, measure states
and picture metadata once. After the profile check the foreground read starts
picture metadata, game history and awards together. The budgeted Health wins
reader checks its game limits before loading awards. Prizes and Health compare candidates to their
already-open ordered awards. A no-op renders that snapshot, including its
acknowledgement state, unless Prizes finds an award with a subject member.
Prizes rereads those ordered awards because account deletion can remove a subject's rows.
A missing candidate triggers a guarded duplicate-safe
insert and one ordered reread, even if a concurrent writer won every insert.
The background Health pass uses the published pointer and version from its
receipt check and needs no post-insert read for presentation.

Each foreground Prizes, Health and Friends GET emits one
`game.progress.read.timing` event with its fixed route, bounded pill category,
Friends/Everyone scope (null on other Progress reads),
elapsed stage and total milliseconds, and counts of games, entries, friends
and boards. `counts.replicaCacheHits` records reuse of a Progress health input. The game-series stage includes its initial award read on Prizes.
Parallel branches can overlap. Private query values and identifiers stay out
of the event.

There are no per-game or per-entry database calls and at most
one domain transaction/pooled connection at a time. First distance reads resolve
one default route for all missing legs (11 provider requests total), then add
two domain queries per new route through sequential state CAS writes. Native
authority runs inside each short write transaction. Incomplete reads skip
settlement and inference. Crypto and provider work stay outside transactions;
each write rechecks current native-session authority inside its transaction.

After a complete `readProgress`, the authenticated `GET /progress` boundary
registers `scheduleProgressSettlement` with `after()`. Health and Friends settle
sequentially after the response, each in a fresh domain-root unwrap-cache scope.
Neither phase builds its page response. A failure does not stop the other phase
or change Prizes; the batch logs only `PROGRESS_BACKGROUND_SETTLEMENT_FAILED`
once, with no exception, member, task or health content. New medals appear on
the next read. Incomplete main reads schedule neither phase. There is no queue,
retry, new route or wire change; the next ordinary read can try unfinished work.

Uncached untyped phrases are deduplicated and classified sequentially in
`after()`, with one Responses and one Decisions call sharing an eight-second
deadline per phrase, no retries, then one sealed cache batch insert. Provider failure leaves the
phrase uncached; interrupted background work can remain pending on a later read.
The classifier uses the existing ideas model/client configuration. The live
synthetic eval runs with `pnpm exec tsx --tsconfig apps/web/tsconfig.json
apps/web/scripts/progress-inference-eval.ts` and an already-provisioned key.

`bank.ts` exposes only checked entries, including the supplied 70 height rungs
and separate 30-rung plank/sleep ladders. `ladderUse` is public bank metadata
needed by the two time screens, not member persistence. `Rung.short` and
`Rung.tagline` are required single-line strings up to 40 characters. Curated
short names retain digits in real names such as Taipei 101 and Apollo 11.
Taglines and model-written lookup prose keep the number-free boundary.
Found rungs have no drawing; their medal uses the explicit `{generic:true}` face.
Typing searches only the bank. `GET /progress/goals?measure=...&q=...&find=1`
admits one explicit lookup through the existing persisted auth rate limiter:
20 calls per member per 24-hour window, across measures. Its selector is keyed
and its counter stays in the existing sealed auth owner; no Progress preference
or table is added. Exhaustion returns 429 without a provider call.
The lookup uses `gpt-6.1-sol`, low reasoning, required `web_search`, strict JSON,
`store:false`, a 30-second deadline and no retry. Input contains only kind,
search words and eligible bank ids/names. A found source must occur in an
`output_text` URL citation, with a height in 1–400,000,000 meters or duration in
1–31,536,000 seconds. Closest ids must be eligible. Invalid semantic evidence
returns no found goal; malformed/provider failures return 503 without provider
content. `Goals.note` and suggestions are response-only. A successful found
write rechecks native-session authority inside `patchMeasureState`, outside
the provider catch, preserving authority and conflict errors. Goals and per-day
choices use `patchMeasureState`. Distance goals call `setRouteGoal` with the
complete canonical series, stored awards and current mutation authority. Typed
routes and checked bank routes with endpoints or loop waypoints use the same
resolver. No new table, endpoint, flag or preference is introduced.

Fixtures cover new, established, year-long, mixed-unit, no-game, gap, privacy,
tie and moment states. They are presentation examples, not expected engine
outputs: mock historical amounts sometimes differ from the checked bank and
the approved health step sizes. Friend avatars use the existing nullable
`avatarUrl` wire field; fixtures use initials rather than real photos. The wire
adds `incomplete` from the plan, health dates for its independent chart,
friend invite/join metadata for rows 02/05/07, and exact sharing recipients for
row 16 and decision D8. Row 16 also needs `departureNotice`; its fixture contains
the drawn footer, but BE2 must resolve the surviving source after account deletion.
Streak obligations serve row 11; route completion history
and `goalPicked` serve rows 09/15. Health medal faces and age-chart amounts serve
rows 02/06 without requiring the client to parse labels or calculate health
results. No endpoint, table, flag or registry is added beyond the plan. Deploy
the additive migration before any Progress caller.

### Progress health and friends inputs

`device-sync/companion-numbers.ts` owns `readCompanionHealthSeries`: canonical,
unrounded daily values, original source labels, units, freshness and settled
step dates. The existing numbers route applies its original display rounding
after this shared read. Progress may reuse a successful projection of the same
member's exact published replica for up to one minute in one Web process.
A hit covers every requested metric and requires the same vault day and settled
step day. Freshness is reassessed on use. The cache holds at most 32 serialized
derived inputs of 256 KiB each and wipes each buffer on expiry or eviction.
Each caller checks live session and vault authority on hits and misses. Session and health authority are checked after vault
decryption as well as before the read. A transport/decryption failure returns
one retryable 503; Progress loads this input before proposing any baseline or
health award. No source values or provider bodies enter error logs.
`settleProgressHealth` owns baseline freeze, health/age scoring, journey and
first-route initialization, and award settlement for both the Health page and
the main read's background phase. The background phase checks the current
session and browser-vault/health authority before reading saved input; absent
authority or a missing replica produces no health writes. All effects keep the
page's session and health checks in their committing transactions.

The background cost gate reads the published replica pointer and version, profile and three
health measure states before any Cloudflare session or replica decryption.
After a successful entire batch, the sole state writer saves `healthSettlement`
on the existing `restingHeartRate` measure. The receipt matches the replica's
`generatedAt`, profile time zone, both member/vault local dates, and the vault's
existing settled-step date (eight hours after day end). Repeated opens with
unchanged inputs perform no Cloudflare session/decryption or health writes.
Each successful load is reused for that publication/date-window tuple; the
three existing date boundaries or a new publication make it eligible again. Failed or overlapping reads may repeat input work: this is a
completion receipt, not a lease. A baseline's `updated_at` alone cannot prove
that the later route and award writes succeeded. No new table or column is
needed. The Health page always loads its chart input but never writes the
receipt; only the background phase records its completion.
An eligible batch has one saved-replica session, three metric evaluations, at
most three baseline CAS writes, one first-route CAS, one award insert and one
receipt CAS, sequentially. First-route resolution retains its eleven bounded
Mapbox calls; later passes use frozen geometry. Crypto/provider work stays
outside transactions, with at most one health transaction at a time.
When that live read returns `NUMBERS_PROJECTION_UNAVAILABLE`, its retryable 503
includes `error.details.health`, decoded by `savedHealthSchema`. This read-only
payload holds join/today dates, win count and metric id/label/unit, baseline,
wins, headline and next target. Saved tiles and next faces use the same metric
presenter as the live response. The headline is the highest saved held-step
improvement, not a current trend; without a step award it is null. Without a
frozen baseline, next is null. Chart, current direction/access, age comparison,
recommendations, sums and snapshot timestamp require live input and are absent
from this saved-only contract. Saved age tile audiences come from the sealed
award detail. Native session and health authority are checked before opening
saved state and again before returning it. The path performs one three-measure
set read and one award read, with existing batched decryption, no parallel
database work, no writes and no additional live read. Other failures retain
their ordinary error response; failure of the saved read is not swallowed.

`progress/health.ts` derives the 28 days before the profile's local creation
date (20 observed dates), 14-day statistics (10 observed dates), and seven-day holds
(five observed endpoints after a complete week since joining). Missing dates
stay absent. Each newly held whole level is a separate candidate dated on the
hold day. Age lines are 25%, one third and 50%, crossed only from a baseline
below the line and held under the same coverage rule. Award comparisons use the
join-date age bracket, so changing brackets does not issue an award. Sleep has
no age wins. Every metric uses the mean. Progress Health has resting HR, Steps
and Sleep; VO2 max is not part of it.
`freezeAndScoreMetric` applies the existing group-report daily metric projection
ranges to readings before baseline/statistic calculation and to any frozen
baseline before scoring. Sleep scales those canonical-minute ranges to seconds.
Out-of-range values are omitted, never clamped; an invalid frozen baseline stays
stored but cannot issue new wins. Existing earned awards are unchanged. These
shared ranges bound held-step enumeration to 230 HR, 1,000 Steps and 96 Sleep
levels per metric, independent of imported numeric magnitude.
The current headline uses the current fourteen-day window, not an older
complete window. Sleep converts canonical minutes to seconds once. All sums
and scoring inputs remain inside the 365-day replica window, and each metric's
`daily` carries that whole window (gaps as null) so a chart's span has its
history before joining. Steps' round totals are medals; Sleep has no total
medals, only its journeys.
Metric access uses the last seven member-local dates, including today. Recent
resting-HR samples establish wearable evidence; a wearable metric with no
sample in that window is `off` when that evidence exists. Phone-only missing
metrics remain `missing`; Steps does not infer wearable access. Historical
values, baselines and earned wins remain intact. This is a data-derived hint,
not an OS permission fact.

`norms.ts` ports the iOS age ranking, including the original-device HR rule.
`age-norms.json` is byte-identical to the iOS resource. The shared synthetic
fixture at `apps/web/test/fixtures/progress-age-rank-golden.json` contains Swift
results for the same metric, value, demographics and source inputs; no member
data is used. Recommendations are the fixed map in `health.ts` and appear only
for a sufficiently observed flat or worsening metric.

Health labels use `progress/format.ts`, including full digits below 10,000,
and clock-style sleep amounts. `healthMedalFace` owns
both earned and next faces. Age `typical` is the median cutoff from the same
age, sex and device table as the percentile. Recommendations carry a fixed
glyph from the contract's closed list, assigned in the existing curated map.
These response fields add no stored state; earned faces stay sealed in award
content under the classification below.
Age medal titles are derived from the saved percentile for both old and new
awards, with the audience only in detail; moments join those words once.

The Steps map reads `readCompanionHealthSeries` and `healthSums`, exactly as the
Health page does, and rechecks health authority before rendering. It never
adds game Steps or measured walk distance. Route `here` and `drawerHere` are
derived unit image coordinates from the same geometry cut and respective
viewports as the card and drawer PNGs; neither is persisted. Sleep journeys
retain the shared `projection()` result, including its nullable `on` date.

The following nested fields are encrypted content under the existing Progress
owners; no additional table or plaintext private field is introduced:

| Owner | Fields |
| --- | --- |
| Measure `state_encrypted.baseline` | `value`, `from`, `to`: frozen health statistic and its observed-date window |
| Measure `state_encrypted.healthSettlement` | `savedAt`, `checkedAt`, `timeZone`, `profileTimeZone`: sealed replica publication/evaluation timestamps and vault/member zones for the completed health batch; never exposed on the wire |
| Health award `data_encrypted.data` | `level`, `baseline`, `value`, `amount`: held step facts; common `face`, `title`, `detail`, `page`, `evaluator`: medal presentation and scoring evidence |
| Age award `data_encrypted.data` | `percentile`: held age crossing; common medal presentation and scoring evidence |
| Friend award `data_encrypted.data` | `amount`, `otherAmount`: crossing facts; `face.member` contains subject id, name and avatar; common medal presentation and scoring evidence |
| Route award `data_encrypted.data` | `from`, `to`, `distanceM`, `startTotal`: frozen journey facts; common medal presentation and scoring evidence |

`friend-cohort.ts` includes the viewer and unsuspended partners from
`game/partners.ts`, filtered for blocks in both directions. The initial profile query applies both block directions and the partner predicate
in SQL before opening names. The final IDs query uses the same predicate. Both
run alongside the independent departure lookup. Only joined,
present seats in live or settled games qualify. A separate departure query
includes void games with a joined, departed seat and excludes cancellations.
The caller rechecks the cohort once after opening private inputs and before
returning names, a departure notice or rankings. Deleted-member notices use the
existing viewer-owned `GamePlayer.departedLabel` and `leftAt`; no former member
identifier or separate deletion ledger is retained. `friend-games.ts` reads
every contributing game in pages of 500, including each friend's
other games, and exposes only exercise aggregates. Individual exercise comparisons admit the
viewer and the selected friend. A board covers one member-local period:
`friendPeriod` turns `range` (Monday-to-Sunday `week`, calendar `month`, the six
calendar months ending this one, calendar `year`, or `all`) and `back` (whole
periods before the current one, 0 to 520, always 0 for `all`) into inclusive
`from`/`to` dates, and totals, ranks and chart points count days from `from`
through the earlier of `to` and today. Period boards read the viewer's lifetime
entries and peers' credited days in that period; when that leaves peer
days out, the catalog shows the viewer's known exercises. Windowed peer data
cannot settle lifetime passes. Steps and Sleep clip the existing health reads to
the period: the viewer's replica keeps 365 days and a friend's pair-board share
180, so older days are absent rather than zero. `earlier` says an earlier period
can hold the viewer's numbers (they joined, or have an amount, before `from`;
for health, also inside the replica's 365 days); it is false for `all`.
Typed quantities use the
shared series contribution function; untyped quantities use the existing member-scoped
inference cache, per-day measure state and the entry's terms version and seat.
Only typed quantity payloads are decrypted; untyped photos/text stay sealed.
The weekly Friends exercise request accepts optional `warm=exercises`.
For up to 32 visible people it can include up to four additional `warmBoards`
using the same authorized contributions, period, units and membership snapshot.
Health pills, Everyone and individual drawers use their own reads. Missing
boards use the ordinary single-pill route. Before opening a friend's health
board the initial room lookup checks for an incoming grant for the metric.
The board owner still checks the exact grantor, membership and generation.
An unscoped health board starts the viewer's replica alongside cohort discovery
and checks vault authority again before returning the board.
Unresolved inference excludes only those check-ins from displayed totals.
Current friends still appear, and known own exercise pills remain available
while classifications are pending. Pass-award settlement waits for all pending
tasks so a partial opponent total cannot mint an irreversible pass. Friends reads return the
deduplicated unresolved tasks with their source-member ids to `scheduleInference`,
the same deferred cache writer used by own Progress. It classifies sequentially,
seals each owner's batch under that owner's key outside the transaction, then
inserts all resolved rows once. The committing transaction rechecks the requesting
session and current friendship while holding the affected pair locks; authority
loss writes nothing. The next read settles awards idempotently.
Duplicate attempts count once and same-date contributions add together. Friends rank raw amounts with competition
ranks; private rows have no rank, amount, chart line or gap. `Progress.incomplete`
and `Friends.incomplete` are always false; shipped app builds still require them. Exercise reads schedule pass settlement after the response using the ranked input.
Friend award commits recheck friendship
and blocks while holding the affected pair locks. Health pills never produce
friend awards.
Everyone is a separate read-only scope on the Friends endpoint for any period
except `all`. The profile command owns nullable `game_profile.everyone_joined_at`;
omitted leaves it unchanged, joining again preserves the timestamp, and leaving
clears it. It also owns `everyone_photo_hidden` (`everyonePhoto`, default
shown): a member who joins with name only has a null avatar on every Everyone
board, their own row included, while Friends boards keep it.
The thin GET/PUT `/api/game/v1/progress/everyone` adapters read or set
`{ joined, photo }` without opening the member's name. Every Friends response identifies its scope
and membership, and one exercise eligibility predicate drives both pill flags
and Everyone admission: a registered exercise with a supported unit other than
`days`. Everyone rejects health/custom measures and individual-friend filters
before opening private inputs.

`everyone.ts` reads joined, unsuspended profiles in pages of 500 and applies
both directions of the canonical block predicate. The viewer needs a current,
unsuspended profile but not membership: one who only looks is added to their
own cohort, sees their place and gets `everyoneJoined: false`, and appears on
no one else's board. It reuses the existing game series reader, daily
aggregation and numeric ordering. Ranks are competition ranks in the whole
ranked cohort; `top` is `ceil(100 * rank / ranked)` once at least ten are
ranked, else null (always null on Friends). Only places 1 to 3 with their ties
(at most ten by position) and up to three neighbours on each side of the viewer
by sorted position are sent, each once in rank order, and only they have names
opened; totals are positive except that the viewer always remains. Rows have a
null join date. Chart lines cover those podium rows and the viewer, or, for a
viewer on the podium, the podium and the next person below it when that row is
sent. After private reads it rechecks membership, suspension, blocks, name-only
photos and the session; departed subjects disappear and no longer count ahead
of anyone shown, and a viewer who left during the read is shown as one who
looks. A missing or suspended viewer profile gets `EVERYONE_NOT_JOINED`. No
health, sharing-room, inference or award work runs for Everyone. Request
cancellation reaches the shared game-series decrypt batches.
The existing canonical-profile-photo media authorization also admits any
unsuspended viewer with a profile for a joined, unsuspended subject whose photo
is on Everyone, for the current photo key only, retaining blocks and report
masking; other uploads and old avatars gain no access, and name only hides the
avatar alone.

The main read's background Friends phase returns before game-series loading
when no co-player has joined. Otherwise it uses one cohort and one game-series
load for every exercise pill offered by the Friends page, without reading sharing
rooms. It reuses the page's pill selection, pending-inference writer and guarded
award commit, scheduling only other members' pending tasks because the foreground
read already schedules the viewer's. Candidates for all exercise pills share one
award insert; subject pair locks are deduplicated and sorted, then the complete
audience is rechecked once at commit. Cohort/game caps and any pending
classification prevent pass settlement. Steps/Sleep never enter health reads
or friend awards in this phase. Collection bounds and crypto batches below
apply once to the batch, rather than once per exercise; authority checks remain
at their read and effect boundaries.
The chart includes every ranked row within the existing reader cap, in ranking
order. A ranked person with no points in the selected range has an empty point
array; private and invited rows never have a chart entry.

Friend Steps/Sleep reads use pair-board projection grants and their 180-day
retained history. A shared series with no observation in the selected range has
a null total and rank. An observed zero participates in ranking. The newest
bound pair game selects the room for both the board and Friends. It must have
exactly two humans and no extra group membership for a Friends grant. The consent preview
names every recipient; `SetSharingBody.audience` echoes those ids so a changed
audience cannot silently receive a grant. Every granting transaction rechecks
the live-provider-backed route, current pair, verified contacts, block/consent/
session state and room roster. `addHostedGroupPairBoardSharingTx` adds only Steps/Sleep through the
existing sharing owner, preserving HR/VO2 and every other grant. Declining
removes nothing. A save that stops after a room commits returns HTTP 200 with
the committed `sharedWith` recipients and `partial: true` if any recipient
was missed. A refusal before the first commit keeps its error status.

Full boards and Friends consent previews include a per-room `sharingRevision`
derived from the sender's four board grant generations and their statuses.
The pair board echoes `expectedSharingRevision`. Friends echoes
`expectedSharingRevisions` keyed by recipient member ID. Saves compare each
supplied revision under the group and sender locks. A mismatch returns
`BOARD_SHARING_CHANGED` (409). Requests without a revision can withdraw or
make a first grant. Restoring a revoked scope requires a current revision.
Deselecting Steps or Sleep on the person board also withdraws that scope from
older eligible rooms for the same pair in the same transaction.

Progress reads every game, entry and current player identity. Deferred friend
inference classifies each distinct member-bound phrase once, with at most two
sequential provider calls each. Sealing runs one owner batch at a time, then one
transaction takes one pair lock per affected friend, the cohort reads, the
existing native-session check and one cache insert.
No provider or key work runs inside that transaction. Each cohort check reads
the distinct partners and latest departure, plus one block query when partners
exist. It repeats after decryption and before committing an award.
Game inputs read contributing game ids once, then games and entries in pages of 500 games,
then the task cache and measure state; their fields are opened in batches, outside
transactions. Names are one batch including the latest departure label when
present. Exercise pills skip sharing-room discovery. Steps and Sleep discover
eligible pair rooms, read the viewer's requested replica metric and open
up to six friend boards concurrently. Each board opens at most one granted
projection for the selected friend and metric. Its two authority transactions
retain both membership identities and check the exact grant generation. One
post-open discovery catches a changed game binding or a bystander in the thread
or group. Only this last discovery reads outgoing grants for the sharing preview.
The full pair board retains its four scopes per person. Sharing likewise runs one
sequential provider observation, transaction and post-commit wake per room; verified
contact checks run twice per room. The existing board/sharing owners retain
their internal database and key-access bounds. Maximum-room tests assert the board concurrency bound, sequential sharing
transactions, exact provider/contact call counts, and
commit-boundary authority checks. The health reader requests resting heart rate, Steps and Sleep and opens their
measure states. It freezes up to three baselines sequentially, initializes at
most one Steps route and performs one award settlement. Steps uses the shared route owner; Sleep uses
the shared time ladder in canonical seconds. Existing awards retain passed
journeys after corrections. A new route resolves at most eleven provider calls,
at most two concurrently, before its authority-checked state write. The ordered award snapshot preserves historical presentation. All vault,
provider and cryptographic work stays outside committing transactions.

## Health wins

Web owns suggestions, posts, comments, cheers, hides and photo attachments under
`/api/game/v1/health`. The authenticated member's `health_feed` flag gates the
routes. Disabled routes return 404. Reading private suggestions also requires
Browser Vault authority.

Private You check-ins use the member-action mailbox. Paired pressures share
one measurement event. Each Combine submission commits one assessment and
its numeric measurements in a single vault batch. Food recall and one-off
answers use the same versioned assessment path. The core replica carries the
allowed assessment responses and dated main-sleep windows. Existing metric
buckets carry the measurements. Check-ins create no hosted control table.

### Audience and disclosure

A post is visible to its author and current game partners. Health and Progress
share the game-owned query for joined, present seats in the same live or settled
game. Cancellation records the event and voids the game in one transaction.
Health applies current account eligibility, the rollout allowlist and the author's
health consent. A game block or health-feed hide in either direction excludes
the other member. The feed evaluates eligibility in SQL and returns up to 20
posts, ordered by `created_at` and `id` descending. PostgreSQL seeks up to 21 rows per
eligible author and merges those results before fetching post content. The
feed opens up to 20 captions, 240 cards and 20 profile names in batches. A
final database check considers only the selected posts and verifies their
versions. The encrypted cursor binds the last scanned date and ID to its
viewer and collection, so a page that loses every post during decryption can
still advance. There is no limit on the number of partners who can qualify.

For a payoff post, PostgreSQL also checks that the viewer is its author or
holds a joined, present seat in the post's game. The feed applies that check
before its per-author limit. Profile, detail, photo, interaction and delivery
reads reapply it through the shared post predicate. Deleting a game removes
its seats and leaves only the author eligible to see the post.

Each comment requires access to the live parent post. A poster-only original
is visible to the poster and its writer. The poster's private reply records
that writer as its recipient and is visible to those two members. Its audience
survives deletion of the original. Blocks and hides also apply between
the reader and the commenter and between the poster and the commenter. A
commenter must be the poster or the poster's current game partner. Web checks
the parent before paging comments and binds its poster to the comment query.
The comment page keeps its 20 newest readable rows and cursor. A recursive
query follows missing parent links from this page. Only content-authorized
rows enter the batched text and identity openers. Web rechecks access after
opening, then walks from the surviving page to return its required ancestors.
An unavailable ancestor contributes its ID, post ID, parent ID, creation time
and deletion or hidden flag. Post details,
attachment reads and push delivery use the same access decisions. Profile numbers come from
`readPairBoard` under existing per-person grants. After consent withdrawal,
members can list their own post IDs, timestamps and versions for deletion.
Post content stays sealed. Members can also delete their own comments.
Members can hide a visible game partner or the writer of a visible comment.
Settings lists up to 500 outgoing hides. Each target ID remains available for
undo. Name and avatar appear while the viewer would otherwise see that person.

### Preparing and publishing cards

A request shares one Browser Vault decode across its wearable, lab and
experiment readers. Wearables select provider and measurement method before
daily aggregation. Browser Vault projection generation 20 carries draw
identity, fasting state and parent result status. Older replicas can omit these fields, in which
case the affected claim is withheld. Each experiment result uses its recorded
outcome metric and units.
Game inputs reuse Progress day, contribution, round-total, ladder and vault-run
calculations. An over-limit game history withholds game cards to avoid
presenting a partial lifetime total. Reading suggestions never settles an award.

The Diet detector reads protein and fiber from the meal replica under the same
vault authority. It keeps one sum per day and nutrient when every logged meal
has a finite value. Meal descriptions, photos and times stay in the replica.
The source revision includes the Diet generation flag. Generated Diet specs
use the existing sealed suggestion set and frozen post envelopes.

The pure engine selects up to 24 eligible cards, balancing categories for its
first 12 selections and reserving a place for each remaining eligible category.
With `MURPH_HEALTH_WINS_RANKING=true`,
Decisions receives one call with the fixed category and detector labels and a
three-second deadline. Web sorts the selected cards by achievement day before
caching them. Same-day cards keep their Decisions order when available or their
engine order otherwise. A source failure can
omit that source. An input timeout returns the last available set, or a retryable
503 if the member has none. Loss of member authority ends the read.
Native authentication and Health content share unwrapped control roots for one
request, and Web wipes the cached keys when the request ends.
Health reads recheck session validity without taking member or session row
locks. Writes retain those locks through commit.
Daily candidate sets track the replica, game inputs, ready route painting
and detector version. The keyed lookup `health_win_set.source_revision` binds
those inputs' revisions to the member. A conditional write publishes a replacement
only if the revision observed before computation is still current. The publication
transaction retains the member's three newest stored days under the profile lock.
Fallback reads use the newest retained day on or before the member's local date.
When serving a set, Web omits candidate IDs found on the member's live posts.
One author-indexed query returns at most one matching digest per candidate (up to 24).
This filter leaves the stored set and its revision available to open composers.
If the opaque-ID keyring is unavailable, Web skips the filter and logs the error class.

For win texts, detectors identify achievements before card IDs and
units change for display. Web seals the descriptor in the candidate wrapper.
A successful composer read records its presentation and returns an opaque,
member-bound `winRef` on eligible candidates. The landing page validates only
the reference format. It has no data lookup.

The minute sweep reads the same inputs and deterministic detector order.
Only the composer publishes candidate sets and creates `health_win_nudge` rows.
With wildcard text enrollment, the sweep pages these rows by member ID and
claims up to 25 feed members for evaluation within its four-minute budget.
A row lock on `health_win_nudge` serializes presentations, local-day claims
and the final diff with mailbox append. A crash consumes the claim. Web prepares encryption outside
the transaction, queues one expiring exact-text wake, then signals the runtime.
Signed Linq egress checks the evaluation start against the presentation
watermark and rechecks current eligibility and the local dispatch window.
Each outbox attempt obtains a fresh dispatch claim. Its question, trailing
rich link and immediate plain-link fallback share that claim.

To publish a suggestion the client submits its candidate ID, option and opaque set
revision. A superseded set returns 409. The post freezes each selected spec
and its revision in one envelope. Removing numbers removes the underlying
measurements and tooltip values before publication. A recorded route map can
retain its shared paths when the member hides the numbers. For cumulative
distance, Web includes a ready Progress painting's immutable URL inside the
sealed chart. Looking up that painting only reads existing route state and art.
Clients render unknown charts with the title, subtitle and an update note.
The server stores no card images.

The payoff endpoint reads up to 24 recent settled pair-game obligations, with
result, current stake, ticket and the players' own profile names. It opens at
most 72 fields in a batch and rechecks access and the selected facts before
returning each original-only card with a digest of its exact spec. To publish,
Web prepares the sealed card before opening a
transaction. Under member authority and the existing game lock it verifies the
payoff facts, inserts the scoped post, binds its ready photo and redeems the
ticket. The usual game redeem command shares the transaction-aware redemption
step. A committed replay returns the original receipt. A second live payoff
for the same game is a conflict.

### See yours

Web opens the selected frozen card through the feed’s content visibility
query. Its `measure` selects one wearable bucket or the labs shard of the
viewer’s published Browser Vault replica. The reader checks the capability
for that source and carries observed presence separately from eligible
readings. Its four-second deadline covers the whole read. Before returning,
Web rechecks viewer authority, post visibility and the frozen post version.
The only write is a rate-limit counter keyed to the viewer. See yours bypasses
daily sets and Decisions ranking.

Preview and publication run the same detector for the viewer’s local day.
The private `mine:<measure>:<kind>` pick selects a card during creation.
Web derives the member’s opaque suggestion ID, applies client units and
checks the chosen variant’s digest before sealing it. The frozen card and
its spec share that opaque display ID, including the miles ID for distance
trends. This lets the existing posted-card lookup suppress a matching
suggestion and prevents publishing both through different selectors in one
post. A committed retry reads its receipt before rebuilding any card.

### Recorded activities

Recording requires the intersection of the Health wins feed and timed recording
allowlists. GPS routes also require the route-recording allowlist.
Clients preview transient activity input, then submit their selected
cards and revisions with the activity. Web hashes the canonical final card spec
after applying the option and client units. A change requires a new preview.
A committed retry returns the post receipt before activity-name admission or
card rebuilding. Sealed summary reads check the stored name's type and length.
Only new name choices, previews, private saves and new posts apply the current
cleanup and refusal rules.
The transaction binds the activity to a single post and preserves the member's
selection order across recorded and suggested cards.

Web accepts at most 360 per-minute heart-rate averages and up to eight final
trimmed paths with at most 1,000 points in total as display data. Only a
selected, sealed post card may persist the series or paths. The phone owns
route privacy. Web checks plausibility and derives a 3:2 frame around the
paths. Only the sealed post card stores the frame. A committed post that keeps
the map gets one painting: Web draws the shared paths on the Mapbox satellite
picture of the frame, the image provider repaints it with the route painted in,
and Web stages the JPEG under the author’s exclusive Cloudflare Images key. Member identity, post ID and activity time stay out of
provider requests; the frame and the drawn paths are what the card already
shares. Removing the route card or deleting the post clears the painting in the
same update, and it is served only to viewers who can see the post. An operator
can repaint a member's unpainted run posts through `POST /api/ops/run-paintings`,
which runs the same job.
Raw heart-rate samples (1 Hz) and GPS fixes stay on the phone. Save-without-posting
accepts summary fields only. Settings export includes saved summaries under the
member's account export authority, even after health consent withdrawal. Account
deletion cascades to these rows.

### Storage and lifecycle

The classification below covers the Health wins tables. Approved metadata
supports ownership, access, ordering and retry checks. Text and card content is sealed under
the author's member-private-field key with the `health-post` scope and the
table, row and field bound to the envelope. Web batches crypto outside
database transactions.

| Table | Encrypted content | Approved operational metadata |
| --- | --- | --- |
| `health_post` | `caption_encrypted`, `cards_encrypted` (one envelope per selected card, including payoff scores, profile names and stake text) | `id` is the client's replay key. `author_member_id` owns it. Nullable `game_id` scopes a payoff to its game. Only cards selected from suggestion sets enter `posted_card_keys`, as opaque keyed digests of the author's member ID and each candidate ID. `created_at`, `deleted_at` and `version` order and fence changes. `cheer_push_claimed_at` coalesces notifications. |
| `health_activity` | `summary_encrypted` holds the activity kind, optional name, start, durations, optional timer, heart-rate summary and route summary (moving distance, climb and split seconds), sealed under the owner's `health-post` scope. | `id` is the client UUID. `member_id` owns the recording. Local `day` supports bounded session reads. `created_at` and nullable `deleted_at` track lifecycle. Nullable `post_id` binds the recording to its post. |
| `health_activity_kind_decision` | None | Shared across members. `key` contains the prompt version, privacy key version and a purpose-specific HMAC of the NFKC-normalized, lowercased name. `kind`, `route` and `timer` hold the classifier's answer before member capability checks. `created_at` records insertion. The table excludes raw names, member references and fallback answers. |
| `health_post_comment` | `body_encrypted` | `id` is the client's replay key. `post_id` and `author_member_id` bind it to a target and writer. `visibility` selects everyone or poster. A poster's private answer stores its partner in `recipient_member_id`. The partner's return reply leaves it null. Recipient account deletion cascades the addressed answer. Nullable `parent_comment_id` records thread structure and clears on hard parent deletion. `created_at`, `deleted_at` and `push_claimed_at` order, tombstone and claim the comment. |
| `health_post_cheer` | None | `post_id`, `member_id` and `created_at` identify a member's single cheer on a post and when it was recorded. |
| `health_feed_hide` | None | `member_id`, `hidden_member_id` and `created_at` record who hid whom and when. Indexes support both directions. |
| `health_you_cache` | `views_encrypted` contains the member’s derived private age and detail views, sealed to owner and revision | One disposable row per member. The dependency digest covers the published replica, data version, owner-scoped credited habit proofs, local day, time zone and scorer/schema version. A conditional write guards concurrent replacements. Live game and profile reads happen separately. |
| `health_age_week` | `point_encrypted` holds the date, estimate and real age from Murph's last computation that week, sealed to owner and week | `member_id` and the local Monday `week_start` key at most one row per member per week. `model_version` names the scorer that produced it. Only the private-cache publication winner writes it, in the same transaction, and a later computation that week replaces it. Weeks before the first saved one are recalculated and flagged. Account deletion cascades it. |
| `game_profile` cover | Member-owned media key references the existing game media store | Cover kind and built-in art key are presentation choices. The active cover photo requires current profile audience. |
| `health_profile_pin` | `spec_encrypted` contains the frozen, dated card or live selector, authenticated to owner and source key | Member, position, source kind, opaque source key and selection timestamp. Three positions per owner. |
| `health_commitment` | `spec_encrypted` holds the idea, weekly goal, its threshold (a step count or bedtime) and the weeks priced at start, sealed to owner and row | Member, the member-keyed `health-idea` lookup (one active row per idea, by partial unique index), start day, optional pause-until day, stop time and creation time. Progress is computed from the private view, never stored. |
| `health_commitment_day` | No health values | Commitment and local day the member tapped Done. Cascades with its commitment. |
| `health_idea_snooze` | No health values | Member, keyed `health-idea` lookup and the day the idea returns. |
| `health_commitment_reminder` | No health values | Member, next Monday or Thursday 9:00 local send time (null means the member said no) and when they answered. |
| `health_working_on` | Daily readings stay in the private replica or the exact board projection | Member-keyed factor lookup, selection day and position. A retained selection keeps its start day when reordered. |
| `health_notification_read` | No health values | One read-through timestamp per member. Settings exports it and account deletion cascades it. |
| `health_working_on_cheer` | No health values | Cheering member, selection owner, keyed factor reference and event time for newly created cheers. Either account deletion or selection removal cascades. |
| `health_win_set` | `candidates_encrypted`, including unpublished card specs, options and private achievement descriptors | `member_id` and local calendar `day` identify the daily set. `revision` identifies the published set, `created_at` records generation time and `checked_at` bounds hourly revalidation. The keyed lookup is described above. |
| `health_win_nudge` | None | `member_id` owns the row. `seen_keys` holds lifetime member-bound keyed digests under a separate purpose from link references. `seen_version` identifies the keyring and achievement identity versions. `baseline_at` marks the first complete nonempty observation, `last_presented_at` fences pending delivery and `last_evaluated_day` claims a local day once. An incompatible version disables sending pending explicit handling. Account deletion cascades this operational state. |
| `health_post_attachment` | `storage_key_encrypted` identifies a legacy sealed photo until its Progress object is purged. | `id` identifies the attachment, `member_id` owns it, nullable `post_id` binds it to a post, `kind` selects the photo or painting slot, `image_key` identifies its private Images object, `status` tracks its lifecycle and `created_at` records admission. |

Post and comment IDs bind a retry to its actor and target. Deletion keeps a
tombstone so delayed requests cannot recreate content. Post edits compare
`expectedVersion` with the stored version. The mutation that creates a
comment or admits an hourly cheer notification also claims its push. A reply
targets the parent author and the poster, excludes the actor, and gives reply
wording precedence for a shared target. Historical unlinked private answers
use their recipient as the reply target. Linked receipts bind the parent ID.
An unlinked private receipt still accepts a matching original after withdrawal.
`deliverGamePush` rechecks health access and the intended member after commit.

The partial unique index permits one live payoff per game. Deletion retains
the game ID on the tombstone and releases the live slot. The game ID has no
foreign key so game deletion can proceed and can never clear the post's scope.
Deploy the migration first, then the audience-aware readers. Enable the payoff
writer only after older readers have drained. Once a scoped post exists, this
audience-aware revision is the rollback floor.

Cloudflare stores and resizes health post photos and run paintings and can read those images. Murph checks that each viewer can see the post before issuing a link that works for up to five minutes.
Feed, profile and single-post reads accept `?delivery=signed`. Web signs the `photo` renditions of the first six readable posts (the first screen) in one parallel round, outside the final read transaction; later posts' images use the image GETs.
That transaction rechecks the session, post audience and version, published attachment bindings and the painting viewer's access and consent. The private, no-store response can include `post.photoDelivery` and `post.cards[].spec.chart.paintingDelivery`. Each contains `{url, expiresAt}`.
Photos use their attachment ID as the stable first-party reference. A stored route painting's first-party path includes `?v={attachmentId}` so a repaint changes its cache key.
Web strips photo metadata and reserves a random exclusive key before uploading the JPEG. The reservation transaction
admits up to 20 pending or ready unpublished photos per member. Publication
binds the ready attachment to its owner's post. Retirement closes reads before
purge. Account deletion retires and purges the member's attachments before
member-owned rows and keys cascade.
A failed purge preserves its cleanup record for retry. For a legacy photo, `migration_image_key` holds the exclusive key until a signed rendition is verified. The conditional write promotes it to `image_key`, then clears the old locator after Progress confirms deletion. During migration, Web can also serve sealed Progress photos and inline paintings. The first Images write requires compatible readers and cleanup on rollback.

See the [Health wins product spec](agent-docs/product-specs/health-wins.md).

## Weekly Game

Recap media retirement receipts live in the additive, FK-free `game_recap_asset`
table, surviving player and game deletion. The existing runtime retention worker
claims recap and runtime-orphan candidates under one combined batch limit,
rechecks ownership and revision fences, then purges outside its transaction.
The runtime-orphan kind constraint is unchanged.


Pair shows use the existing recap notification on GPT-6.2 Sol with the normal
hosted group turn sandbox, cwd and tool surface. Writing uses Flex with a
twenty-minute capacity budget in an unbound per-generation assistant session;
the system mailbox retries Flex capacity failures at five-minute intervals,
resuming that session's native binding. The next attempt at or after twenty
minutes uses standard service, without interrupting active generation.
Standard-tier capacity failure settles through existing template or
remake-retirement recovery. The room session owns context and delivery.
Media provenance and song timing stay in the per-turn host-memory map. A retry
resumes the native thread but must regenerate media from an earlier failed
attempt: existing files and writer-writable metadata cannot confer media
authority. No durable media provenance receipts are written or read.
`read_game` writes the scoped game material, shared chat and lore to files in
the recap task directory and returns only the craft guide and their paths. Its
result therefore never grows with the game: Codex cuts the middle out of a tool
result past the model's output limit, and the model cannot recover it, while a
file can be read in parts. The host resolves reference photos named by path or ID.
Pair recap identity references include each player's own profile photo and the
contact photo saved by the other player, attributed only to the pictured subject.
Contact photos follow the same current-key revocation and game-wide retirement
as profiles; private label words and the owner are never exposed.
Every available reference photo, Murph's character sheet included, is
materialized in the recap task directory with a vault-relative path so native
`view_image` can inform casting and the same path can name the reference. Failed
reference fetches omit the path without blocking the recap. The recap task
directory is runtime scratch under `.runtime/tmp`, which a saved workspace never
includes, so players' photos, generated media and the chat copy last only as
long as the container. A resumed attempt reads the game again.
The recap turn, never a model argument, makes media a file and fixes its format:
the agent supplies a prompt and reference photos for each JPEG scene and a
draft path plus singer description for the continuous score, then calls
`write_recap` once. The host derives five-second page cues and a twenty-second
sung chunk from that draft. One song asset serves the full score and a
frame-aligned song slice; the native contract owns their clocks. The host uploads selected bytes and Web publishes
through the canonical transaction, retaining the current source authorization,
asset retirement and replay owners. One accepted story owns one chat line plus
link, and with an accepted recap video that video beside the line (below).
Groups retain their existing writer rules and payload.
Runner-to-Web requests share one cap equal to Vercel’s request ceiling.
The cover capability serves a no-store 1200x630 JPEG crop for link previews;
the accepted portrait remains unchanged in the show.
The [native contract](agent-docs/references/recap-show-contract.md) owns decoder
fixtures; the iOS presentation is unchanged.

An authenticated material response sets a tiny native in-memory recap scope.
The existing egress boundary counts up to seven forwarded media requests in that
scope and skips ordinary subscription/allowance vetoes for that media. Neither
model arguments nor request headers can grant scope. Container restart may reset
the count. Ordinary Responses, websocket upgrades and Live add no recap calls.
Existing bounded media recipes and Worker-owned credentials remain; keys never
enter the shell. No reservation, price estimate, submission freeze, preview or
lore acknowledgement is required. Initial failure publishes plain text; failed
regeneration preserves the existing recap, retires its lifecycle receipt and
sends nothing. A later regeneration ID remains eligible. Deploy Web then runner;
drop the obsolete runtime-owner column via the post-deploy contract migration.
Ordinary turns and plain/group recaps retain the stable provider cwd.

Submission validates canonical material, freezes the draft and selected receipts,
registers cleanup ownership before each upload, and accepts only complete verified
bytes. Fresh runtime, room, roster, witness and reference checks guard each
boundary. The FK-free recap receipts let the existing retention worker retire abandoned/replaced media;
permanent retirement tombstones prevent late uploads from restoring access.
A refreshed fallback selection derives a fresh cover key from its frozen deadline
and content, retaining the current cover atomically with acceptance; expired
receipts and tombstones remain terminal across mailbox retries.

A pair show's envelope may also hold one recap `video`: a single MP4 stored as
up to four sealed parts of at most 2,000,000 bytes on the same receipts, keys
(`recap/<generation>/<sha256>.mp4`) and tombstones as scenes and the song. Only
the whole file has a hash, a length, a duration, a frame size and one
deduplicated source list, which includes every source of the scenes it shows;
parts are not assets and the limit of five assets is unchanged. A write brings a
candidate. Web joins the staged parts outside the transaction, checks the
declared hash, walks the MP4's boxes for its duration and frame size, resolves
the declared sources itself, and leaves a candidate that fails any test off the
accepted recap. The request carries the candidate unparsed, so one Web cannot
read costs the video and never the recap. The video's own sources are checked
when it is selected and again on every read; the accepting transaction rechecks
only the assets' sources, so a source that changes in between leaves a video
nobody can open, not a failed recap. The first acceptance decides the video: a retried or replayed
write gets the stored recap, and write and recovery results name the accepted
video (generation, hash, length) or `null` only to a runtime that asked, so an
older runtime never sees the field. `recapStorageObjects` lists a recap's
stored objects for receipt retention and serving; a part is served as
`video-<index>` through the asset route under its parent video's sources, the
media switch and the generation. Retirement is by game and generation, so
regeneration, a post removed for everyone and account deletion retire parts
with no code of their own. `MURPH_GAME_RECAP_VIDEO_ENABLED=true` (pair shows
only) lets Web stage parts, accept a candidate and add `game.poster` to the
recap material; stored videos stay readable while it is off. With it on, Web
also writes `video: true` on a pair recap wake, regenerations included. The
envelope reader is the Web rollback floor
once a video is stored: the previous release refuses an envelope with `video`.
Live Web protocol admission carries a `recapVideo` witness, so a runtime is not
activated against a Web that cannot read these requests.

The runtime reads the same feature before anything writes it. A recap wake's
response policy may carry `video: true`, for a pair show only; the parser, the
saved pending state and the recap scope accept it, and the turn runs unchanged.
A stored outbox intent may carry `recapVideo`: the accepted identity plus
whatever the delivery owner records beside it. The intent reader keeps extra
keys, drops a value that is not an identity instead of quarantining the intent,
keeps the field across ownership-checked rewrites and sends the text alone.
Tool results may name the accepted video. A runtime before this release refuses
a wake with `video` and quarantines an intent with `recapVideo`, so this release
is the runtime's rollback floor once Web queues such a wake or a later release
stores such an intent.

On a wake that asks, the file variant of `write_recap` renders the show after
its scenes and song upload and before the write. The host presents the draft
with `presentGameRecap`, as the app's payload is made, and writes the verified
scene and score bytes, the photos fetched again by reference, and the result's
names, scores and `game.poster` into a render directory under the runner's
own home (`.murph-recap-video/`), never under a temporary directory or the
vault: the model's permission profile writes both of those, and a link planted
there could make ffmpeg overwrite a file outside the sandbox. The model's
`game.json` never carries `poster`, so its input is the same with the flag on
or off. The installed renderer's own `child.js` runs as a separate Node process
in a new process group, with a 512 MB heap and an environment of `PATH`, `HOME`
and `LANG` only. One 180 s budget covers the photo fetches, the render and the
part uploads; when it runs out the recap is written without a video. A
cancelled turn kills the whole group (the drawing process and ffmpeg) and
writes nothing; the child removes its directory and kills its group itself when
the runner's pipe closes or its own deadline passes, and each render sweeps
render directories a dead runner left. One render runs per runner at a time; a
second recap meanwhile makes no video. The file goes up as `video-N` parts of at most 2,000,000 bytes and rides
the write as a candidate. Every refusal, timeout, crash, oversized file, part
Web refuses (`recap_video_unavailable` while the flag is off) or failed upload is
"no video": the write is then byte-for-byte today's, and the candidate and the
temporary directory are removed whatever the write returns. Web's first
acceptance decides the stored video.

Delivery. When the write or a recovery names the accepted video and this
runner holds exactly those bytes (hash, length and generation), the file moves
to `accepted-<generation>-<hash>.mp4` beside the renders and the turn queues
the line and link with `recapVideo` (the identity only) on the outbox intent;
otherwise the intent has none and the recap goes as today. The intent never
names a file: the model's shell can edit an intent, so the sender derives the
one possible path from a well-formed identity inside the runner's directory. Only a
text-only Linq intent carries it, and a replayed create keeps the stored
intent and its decision. The outbox hands it to the hosted Linq sender, which
makes one decision before the message's first request and saves it with the
outbox's ownership-checked compare-and-set: Web's authority-only egress check
says the video may still go (`recapVideoCurrent`, `isRecapVideoCurrent` for
the delivery key's own game, read before the claim's transaction), the file is
the accepted bytes, and Linq takes it as an attachment (an authority-only
provider boundary, no dispatch fence), saved as `form: "attachment"` with its
id, then asks Web once more now the upload is done; any failure saves
`form: "line"`. An answer that carries a delivery block counts as "no". The
file is removed once a decision is saved. Every send asks Web again, and so
does each request whose body carries the attachment (the client's own retries
included): when the video may no longer go the request does not leave and the
outbox's next attempt sends the line alone; when Linq refuses that request
outright (400, 413, 415, 422) the decision becomes the line alone and the
attempt fails as retryable, so the line and link still go once. While allowed,
the saved attachment rides the first send after the line's text and the link
goes alone as today; once not, the decision moves to the line alone for good. A decision only ever
moves toward the line alone. A restarted runner has no file and sends the line
and link. The message keys are unchanged, so the video can be sent at most
once with its message; a regeneration is a new message with its own video.
Accepted media uses private generation URLs; a thirty-day opaque cover capability
exposes only a composed cover. Failed scenes retain their text, failed songs are
omitted, and exhausted generation uses a validated three-page plain fallback.
There is no asset mailbox executor, post-acceptance provider call or pending-media
presentation. Accepted assets are complete; clients never poll for media completion.

Canonical usage stamps are appended by trusted code. Pending stamps are repaired
without a model call or send; the existing mailbox checkpoints the repaired lore,
acknowledges its exact generations, and resumes that same item. New acceptance
waits for this acknowledgment. The export combines settlement-bounded paginated
player ingress with committed room replies, reports retention gaps, and uses the
existing thirty-day conversation owners rather than a recap transcript archive.


Operator recap regeneration reuses the lifecycle receipt, minute sweep, hosted
notification and recap validation/delivery owners. `game_event.command_key`
records one request and acceptance per bounded regeneration id. The existing
`game.recap_encrypted` is retained until the accepted replacement commits
under the pair and game locks. No alternate story store or queue exists. The Ops
command and rollout/rollback contract live in the weekly game spec.

Recap publication records an immutable `recap_witness` event with the permitted
entry IDs in the mailbox append transaction, under the game lock. One source
validity check guards material reads, seal, replay and dispatch: every witnessed
entry must still be permitted. Takedown clears a story that may quote the removed
post in the same transaction, without changing the settled result. Existing
stories that may hold a post removed for everyone are hidden from every viewer;
their ciphertext stays until a separately approved cleanup. There is no data
migration or deploy-time pass over stored stories in this change. The stored
story's generation is the newest accepted regeneration, or the original recap
generation when none was accepted. A missing or malformed witness cannot rule
out the removed post. Detail and Home batch this lookup in two event reads only
when stored stories have removed entries, then re-read those games' ciphertext
in one batch. A changed ciphertext suppresses that read so a clean replacement's
witness cannot admit the older words. Ordinary views and history add no reads.
Reports keep their existing viewer-specific suppression, and withdrawals or
retakes alone do not hide a story. A clean accepted replacement can show again.
Existing mailbox items remain legacy generations with no witness; they proceed only
while no entry has been removed or reported, and takedown clears their story
conservatively. Web retires stale published, unclaimed generations by marking the
existing receipt `skipped` with `game_recap_retired`, at takedown or the next
material read or seal. After runtime authorization, recap tools answer the shared
`GAME_RECAP_GENERATION_RETIRED` value before roster work; the runner consumes it
without sending. Temporary unavailability and claimed provider work remain
uncertain. A pair receipt skipped as `game_blocked` is also terminal after
unblock because its room cannot be restored. A block row alone remains temporary.
A group block skips nothing, so its generation waits and completes after the block
lifts. Older group receipts already skipped as `game_blocked` are terminal.
Regeneration previews use the pure witness check
without writes; execution retires stale work before reserving a clean successor.
The runner image
with the #4653 consumer must be live before this Web activation merges.


`apps/web` owns the weekly game (product: `agent-docs/product-specs/weekly-game.md`).
The pure roster helpers bound member-set operations to ten. The common rules
select pair or group policy from immutable `max_players`, never roster length. Rule state retains the complete roster and entries;
viewer projections receive hidden-member and hidden-entry sets, including before
entry decryption. Task, result and scalar-ticket compatibility stays in `views.ts`.
Views, shared progress and settlement reuse invocation-local entry indexes without
persisted counts or caches. Production admission and pair policy remain unchanged.
Postgres state tables are the truth: `game_profile`, `game_contact_label`,
`game`, `game_invitee`, `game_player`, `game_entry`, `game_ticket`, plus
`game_event`, an append-only history (ids, numbers and fixed server-authored
refusal reasons only). Change proposal identities use its nullable unique
`command_key` for replay after resolution. `game.max_players` is immutable size
policy (2 or 10). `MURPH_GAME_GROUPS_ENABLED` in `access.ts` gates group creation, joining and new Talk notes: off unless `true` in production, on by default elsewhere.
Persisted groups remain readable, settle and support deletion with admission off.

Pair and group Prove it cases append a `challenged` event and reserve one
`game-challenge:<gameId>:<entryId>` lifecycle receipt under the game lock.
The pure rules projection owns each player's one spent case across opponents.
Withdrawal, replacement and group departure void the case; a later accused-owned
incomplete event permanently concedes it, even after score restoration. Cases
are bounded by admitted players (two or ten), two attempts and game length;
the batched query returns only the latest accused/day concession id per case.
App group admission prepares the bound provider audience before locking and
revalidates it through `readGameChatAuthority` before spending the case.
Notice facts contain only profile names from that game's remaining-player cohort,
the target day's inherited task (the shared default for groups), day and posting time.
Private task overrides, app views, labels, captions, excuses, replies and media never enter notices.
The exact-notice delivery validator locks the game after route authority and
rechecks the case and prepared room for both mailbox publication and final claim.
Mailbox append and receipt transition commit together. Crypto/provider work stays
outside transactions; stale work is skipped, unavailable providers remain retryable.
The weekly game spec owns eligibility, wire fields and case semantics.

`http/capability.ts` reads `X-Murph-Game-Multiplayer: 1`; the command boundary,
reads, public invite preview and media reads pass it to the existing service.
The Web `/g/[token]` page, metadata and OG image are capable server renderers:
they read with multiplayer enabled and no member identity, then render only
public shared group terms and the starter headline.
Group collection predicates precede query limits; direct targets fail with the
existing not-found shape for legacy clients. One `views.ts` serializer uses the
capability flag for participation, frozen standings, ticket parties and group
history, preserving legacy pair JSON and pending invitees. Group Home retains
the viewer's own entries for every calendar day, including settled cards, while
peer entries and status appear only on the current live day. Detail retains all
days and peers. History selects at most twenty groups with twenty-five recent
rounds each, independently of the existing fifty people and fifty pair rounds.
Records count the selected rounds for both forms. Ordinary `jsonOk` owns every
response; there is no streaming helper, pagination or new storage. Home/history
signatures run at most six at a time; a post response authorizes and signs at
most nine newly unlocked peer photos. See the weekly game spec for exact fields,
leave/terms routes, authenticated preview additions and `canStartGroups`.

`audience.ts` owns exact addressed-set identity alongside the existing lore
fingerprint. Preparation normalizes one to nine transient recipient handles plus
the starter's verified handle, resolves members and rejects duplicate handles or
people. A narrow `game-audience` HMAC domain uses the existing privacy keyring's
read candidates. Creation locks those candidates in stable order, revalidates
prepared identities and counts at most ten open games per audience. It reuses a
matching `audience_key`; retired unreadable keys cannot be reconstructed. No raw
handle or extra identity table is stored.

The starter joins at creation. A second remaining acceptance activates a group;
waiting groups have no expiry. Original invitees claim seats 1–9, outside bearers
10–18, with ten lifetime admissions including retained departures and no rejoin.
Late joining keeps Day 1 and duration, freezing the effective `joined_at` and
zone. Eligibility is `clamp(daysBetween(dayOne, localDate(joinedAt)), 0, length)`.
The initial 15:00 cutoff does not discard a late joiner's current day. Join and
leave settle due state first under the game lock. A starter's direct `editTerms`
requires the expected version and rechecks that the game is still invited.
Live group app and chat terms share canonical preparation: merge hidden task
overrides, seal outside locks, then revalidate the remaining member/seat basis,
version, ciphertext and room authority under the game lock. One locked proposal
primitive owns replay, pending state and events for full terms and Start now.
Remaining seated players vote once per ask; a strict majority, including the
proposer, applies it. Pending JSON owns votes; `change_voted` events own replay.
Freshness precedes each first vote, while historical same-vote retries survive
resolution. Canonical rule loading includes surviving entries and a bounded
posted-event history probe so deletion cannot reopen Start now eligibility.
Group writes take the game lock without the pair lock. `change-resolution.ts`
owns terminal pending-state removal, canonical keyed reason/tally and eligible
notice reservation for votes, reads, settlement, leave and retained deletion.
The weekly game spec owns timing, projection and rollout rules.

Leaving before settlement retains evidence, excludes access and competition,
and voids a waiting invitation or an activated group below two remaining players. Group settlement waits
for the latest remaining final local day plus applicable existing offline grace.
Count scores stay capped, weekdays count eligible scheduled completions, and
pre-join days are never misses. Scores and eligibility freeze by seat; a proper
subset tied first shares one prize ticket, while an all-way tie creates none.
Any surviving participant eligible at settlement may redeem while both party
sets have a survivor. Pair stakes and redemption remain unchanged.

Same again requires a participant from the original addressed audience. It copies
audience identity, invitations, group word and terms, remapping task seats when
the starter changes; unclaimable erased invitations are dropped. Outside bearers
may create a fresh challenge. Group words,
shared task, sparse overrides and prize text remain in encrypted `TermWords`.
HTTP capability, group serializers, notifications and chat admission share the
existing game owners; production group admission remains dark.

Invitations retain original seats and optional member/keyed-lookup identity,
never recipient destinations. An invitation's pending private label belongs to
its creator; acceptance copies it into that viewer's contact label and clears
the pending value. Joined players use primary key `(game_id, seat)` and retain
unique `(game_id, member_id)` for the entry FK. A deleted player retains their
seat with null member and non-null `left_at`; seats never move. Ticket parties
reference seat arrays; `views.ts` alone produces released scalar pair parties
and the unjoined-invitee placeholder. No placeholder is a joined player.

`words_owner_member_id` explicitly owns shared ciphertext independently of the
starter's nullable `created_by`. Its restrictive profile FK prevents accidental
key loss. Account deletion prepares crypto outside the transaction, then locks
games in id order and compares the complete roster/invitation/ciphertext snapshot
before applying. It transfers shared words to the lowest-seat surviving profile,
deletes the leaver's entries before nulling the member FK, clears pending changes
and recap, and retains only each survivor's own encrypted name on the tombstone.
No viewer inherits another viewer's private label. A deleted, never-joined pair
invitee also becomes a seat tombstone, with null joined time and zone. Its
invitation loses its member, lookup and private label; `pending_label` only ever
means the inviter's private invitation label.
Open pairs become `void`; storage-level groups stay live with at least two joined
survivors. Settled scores and ticket seats stay frozen. Nobody remaining means
explicit game deletion. Preparation reads at most 101 residual games and counts
at most 101 residual Talk notes; each caller-owned database-only transaction
applies at most 100 of each. Processed games leave the participant selector,
and redacted notes leave the author selector. Each page clears its departing
invitees so an unjoined pair seat cannot be inserted again. The final page
proves neither selector has residual dependencies before global reference
cleanup and member-key removal.
Names, tasks, stakes, labels and excuse transcripts are app-encrypted before any
transaction; rule and settlement structure remains plain.

Migration `20261102230000_game_seat_storage` is an owner-approved direct
cutover, including conversion and old-column removal. It intentionally breaks
old Web game readers during the predeploy/build window. `apps/web/README.md`
§ Direct game storage cutover owns the deploy order and rollback floor.

The v1 schema widens retained game lengths to 1–365 and entry kinds to include
words, route and reps, and stores per-poster sealed summaries in nullable
`game_entry.payload_encrypted`. A separate nullable blur preview needs no
decryption. New writes require 3–365 days (default seven) and one prize
or dare; legacy lengths and stakes keep their read/settlement semantics. Both
new pair stake kinds issue one loser-to-winner ticket, none for a tie or perfect game.
An optional pair `both_get` entry issues two single-seat reciprocal tickets only
when both players have zero misses. The prize or dare remains first; slot merges
preserve an unnamed entry and its key in structural terms and encrypted words.
Compatible stored and hosted readers precede the change writer and offer trigger.
Ticket views derive kind from the existing stake key; no duplicate kind is stored.
Pair tasks lock when either player's Day 1 begins; the prize or dare stays
changeable by mutual agreement until settlement is due. Acceptance/approval uses the actor's local
03:00–20:00 same-day window and the other player's current game date, preserving
any selected later start. Streak derives from scheduled live entries; usual kind
uses one bounded latest-entry read on the member index alongside Home's existing
queries. Chat day statuses are capped at fourteen per player with whole-game totals.
Deploy and converge the compatible runtime reader before publishing these values.

Self-reported incomplete days use nullable `game_entry.incomplete`; null is
ordinary credit. `completedEntry` excludes flagged posts for score and shared
progress; streak and settlement use the same flag. Artifact visibility still
uses posted attempts. `update_game` accepts `mark_incomplete` / `restore_day`
with an explicit date, resolves only the accepted speaker, and requires the
bound live chat under the game lock. At most two day attempts are updated,
with one metadata-only `day_marked_incomplete` / `day_restored` event. Retakes
preserve the flag. No artifact and repeated actions write nothing. The app
entry view adds only optional `incomplete: true`; the new tool receipt appears
only in responses to the new operations. Deploy the additive migration and
Web consumer before the runtime producer; legacy requests keep their response
shape and existing closed status enums. No new provider call or crypto work
is added to the mutation transaction. Relative dates use the acting message’s
occurrence time, not a later read/processing time; an ambiguous timestamp
requires clarification. Once corrections exist, flag-aware Web is the rollback
floor: older scoring could freeze incorrect settlement. Use compatible forward
fixes; runtime rollback alone cannot make old Web safe.

`update_game mark_complete` is the chat's one way to count a day as done, under
the same speaker, bound-chat and game-lock rules. With a flagged post it clears
the flag like `restore_day`. With no post it counts the day on the player's
word: `decideDayCompletion` allows only a scheduled day that never had an
attempt, today included, in a game whose check-in kind is `any`, so it is the
same words post the app would take. The post is the player's
own words, never text Murph or the server writes. A request without `text`
checks eligibility and returns `words_needed` with no write, so Murph asks what
the post should say; the next request carries their answer as `text`, one line
of at most 140 characters under the same parsing and moderation as any written
check-in. The credit is then an ordinary attempt-1 `words` entry with that
sealed text, plus one `day_credited` event and receipt status `credited`; it
sends no post push. No schema or view change is needed, so score, streak,
settlement, unlock, recap and older apps treat it as any words post, and
`mark_incomplete` can take it back. A day off, a day whose post was withdrawn
or removed, and a game that requires a photo or heart rate are refused before
any words are asked for. Murph is offered only
`mark_complete`; `restore_day` still parses for runtimes and resumed threads
that predate it. Deploy Web before the runtime: an older Web rejects the new
operation, and only the new operation returns the new receipt status. Rollback
is safe because the entry is ordinary data.

Both day corrections stay open on a settled pair game for
`GAME_SETTLED_OPEN_MS` (7 days) after `settledAt`, the same window its game
chat stays admitted (`GAME_CHAT_SETTLED_ACCESS_MS` is that constant); after it
the refusal is `GAME_NOT_LIVE` with the plain reason, and a group game keeps
its refusal from the moment it ends. `decideDayCompletion` applies the live
rules unchanged, except that a finished game has no open day and its days are
the ones that had started when it ended (`settledGameEnd`), so a date after an
early finish is refused. A pair game that has ended by its clock but is still
stored as live is settled first, inside the same lock, by `settleLoaded`, so
the correction never depends on a read having come first. `setDayCompletion`
then settles the result again from the same `decideSettle`: it replaces
`game.result` and calls `settleTicketsTx`, the one ticket writer first
settlement also uses. That writer matches tickets by stake and by who owes
whom, counting duplicates; it keeps a ticket that is still owed (a done one
before an open one), issues one that is newly owed, and removes an open ticket
that is no longer owed. A ticket already marked done is never touched, and
`redeem` answers a ticket that is gone under the lock with `TICKET_NOT_HELD`.
`status` and `settledAt` do not change, so chat admission, billing, the recap
reservation and rematches are untouched, and nothing is announced or pushed.
The correction is refused when the stored result no longer equals what the
current posts decide (`storedResultStands`: an Ops takedown or a deleted
account since the end), so one player's correction cannot move the other's
score. One `result_corrected` event records the day, the scores before and
after, the ids of tickets added and the id, stake, seats and created time of
each ticket removed; the existing day event records who and when. When the
outcome changes, the `update_game` response carries the exact line to say in
the existing optional `chatLine`, with "The recap was made before this
change." appended once a recap exists: the recap is left as made. Web sends a
settled game's `progress` to the runtime only while the write would accept a
correction (inside the window and with a stored result that still stands), as
the days stood when the game ended. The runtime shows those days, sends the
day-correction rule for exactly those games, and counts each toward the
several-games rule so a date that fits two games gets a question. No schema or
contract field is new, so Web and the runtime deploy in either order: an older
runtime confirms the day without the result line, and an older Web refuses
with "This game has ended."

`runGameCommand` is the single write path, for the routes now and Murph's tools
later. It validates the command (`command.ts`), checks uploads, seals words,
then locks the game row, reads the database clock, asks a pure rule, and writes
state plus its history rows. There is no request-id dedupe: every command is
keyed by its own ids or state, so a repeat writes nothing. Pairs derive from
indexed `game_player` rows; there is no roster-key column,
pair table or stored count. `GAME_MAX_OPEN_PER_PAIR` permits ten unexpired
addressed invites, unexpired negotiations or live games. Admission takes the
existing pair advisory lock before the game lock and counts other open games;
joining an already counted invite or approving a negotiation consumes no extra
slot. Unaddressed links acquire their pair only at join. There is
no timer or cron: whether a game is over is computed from its state, and reads
(and a player's next accept) settle it under the lock. A rematch of a settled
1v1 records its addressed invitee (`game_invitee.member_id`), who alone besides
the challenger can read it and its invite token. Reads are viewer-scoped:
another player's entry is omitted from the response, not just its media URL,
until the viewer has posted that day; media reads use the same rule. Media
authorization applies participation, reveal, withdrawal, report and rollout
predicates before its single-row existence limit; repeated content keys cannot
hide an earlier visible use. Home prioritizes live games in SQL before its
bounded candidate window. Rematch creation rechecks `previous_game_id`
descendants and pair capacity under
the existing pair lock; the ancestry index avoids repeated whole-table scans.
An open direct rematch conflicts, including the other player's open offer in
either race order, a settled descendant makes its ancestor outdated, and
unrelated chains do not conflict. Grace accepts captures only from the day
that just ended, with the existing clock slack at both boundaries.

`/api/game/v1` routes are thin: they fold path ids into one command. Writes:
`PUT /me/profile`, `POST /games`, `POST /invites/:token/accept`,
`POST /invites/:token/negotiate`,
`DELETE /games/:id` (unstarted invite cancellation),
`POST /games/:id/entries`, `DELETE /games/:id/entries/:entryId`,
`POST /tickets/:id/redeem`, `POST /games/:id/reports`,
`POST /invites/:token/reports`, `PUT /invites/:token/block`,
`PUT /blocks/:memberId`, `DELETE /blocks/:memberId`, and `POST /media`. Reads: `GET /home`,
`GET /games/:id`, `GET /invites/:token`, `GET /media/:key`. They use a plain
Better Auth bearer session, not the paid-member check, because invitees play
free; the global flag hides every route while off. When on, every signed-in
member can enter and start games; individual game and content authorization
still follow the roster and visibility rules. The invite preview and
`/g/<token>` page are unauthenticated and honor only the global flag. Dev
time-travel routes return 404 in real production; they move a per-game clock
(`game.dev_clock_offset_ms`, added to the database clock as that game's "now"
for writes, settles and views) and never rewrite dates. Versioned terms carry
`checkInKind` (legacy omission means `photo`); the posting-day terms require
that artifact kind before consuming an attempt. Media is images only
(JPEG or HEIC, at most 4 MiB), including explicitly shared heart-rate graphs; keys are the uploader's prefix plus the SHA-256
of the bytes, so a retried upload lands on the same key. Deployed game images
are private Cloudflare Images objects, explicitly exempt from application-level
content encryption so the CDN can resize them. This includes rendered game
heart-rate graph images, never raw samples or other health records. Web still
authorizes every viewer against the current game/profile rules before the
Worker issues a five-minute signed capability. The `GAME_IMAGES` binding uses
provider-assigned UUIDs with `requireSignedURLs: true`; no signing key or Murph
bearer goes to the native client/CDN respectively. Fixed `gameface` (240px square crop), `gamethumb` (480x640px center crop),
`gameavatar` (600px scale-down) and `gamephoto` (1600px scale-down) variants strip metadata.
The 3:4 photo preview preserves detail after landscape-to-portrait cropping;
faces use their own smaller square rendition. Rendered cards retain their whole image. All account
variants must honor signed access; public-bypass variants are prohibited.

The member-bound `game-images/{stage,delivery,stat,purge}` routes need no hosted
workspace. Staging conditionally creates a `.image.json` pointer under the
member's opaque R2 prefix, using the existing hash path for game images retained
until account deletion or a separate `x/{uuid}` path for exclusive JPEGs that
also records the verified SHA-256. Purge tombstones an exclusive key before
deleting its provider image and clears the provider UUID once deletion is confirmed.
A confirmed-private upload that loses pointer election releases its admission
receipt after attempting deletion. Account deletion sweeps any surviving orphan by creator.
Native clients request `?delivery=signed&variant=thumb`,
`face`, `avatar` or `photo`; old clients still receive a bounded image-byte proxy. A post sent
with `?delivery=signed` answers with the same signed `photo` capability on each
other player's entry that post unlocked (`GameEntryView.delivery`), after the
same `authorizeMediaRead` check, so the reveal needs no second request; one
that can't be signed is left for the client to request. A missing hosted pointer
triggers a legacy encrypted-object lookup before returning 404. Web still owns the
member control-domain key and original media-key AAD: on a missing image pointer,
delivery or stat reads the old envelope, decrypts with `openGameMedia`, and sends
the bytes through the existing `putGameImage` path. That path validates the content
hash and preserves conditional pointer creation and account-deletion fencing.
Web clears decrypted bytes after upload and retains the encrypted source for
retries and rollback. No new Worker route or crypto authority is needed. Local
stacks keep plain files on disk.

Progress pictures have a separate owner-only Web route and random
`progress/<random-id>.jpg` identity. Web seals JPEG bytes under the member's
control key with `game-progress` scope and table/key/field AAD before the
Worker stores them. They never use game photo, avatar or recap keys. The
member-bound `progress-pics/{stage,read}` control routes share recap's
conditional-create storage primitive. Progress validates uploads once at the
Worker route and decodes its own typed records directly. Recap retains its
existing envelope normalization, stored-record validation and error responses;
the shared primitive does not change that shipped contract.
`game_progress_pic` purge replaces the
same object with a permanent content-free tombstone outside account-prefix
removal; neither a delayed upload nor legacy recovery can replace it.

Picture reads require the requesting owner's live row both before retrieval
and after decryption. Deletion retires the row before awaiting the Worker
purge and reports failure if that purge fails. Account deletion, after its
existing suspension fence, reads at most 10,001 picture rows per member and
rejects an incomplete collection before any purge. An admitted collection has
at most 10,000 serial object retirements and one bulk row deletion, all outside
database transactions; failures preserve the rows and block account deletion.
There is no pagination recovery or automatic retry. Upload admission
rechecks native auth under the member lock before registering the random key,
so account cleanup also fences uploads still in flight. Registration reserves the
key as pending. A successful stage publishes the pin and canonical UUID-bound
metadata while the row is live. Older rows remain visible. Legacy uppercase
metadata opens under its original spelling. Unreadable rows mark the read
incomplete while other pins remain available. Live picture lists read
10,001 rows; more than 10,000 marks the input incomplete and yields no truncated
pins or award evidence.

The JPEG upload route admits at most 2 MiB and 2048 pixels per dimension before
storage effects. It reuses the five-query game-series reader and reads the
profile timezone alongside it (at most two pooled connections), then registers
ownership with two domain queries in one transaction and performs one final
liveness read. Crypto and the single Worker stage request remain outside the
transaction; existing auth/root-key readers retain their own query bounds.
Pins use the cumulative value on or before the capture's member-local day;
they persist no health total. The games view admits the complete picture list
before route initialization or award settlement and attaches pins by measure.

For this object store, `version`, the plaintext-byte integrity `hash`, random
object identity and `retired` marker are approved operational metadata.
`envelope` is encrypted content; the owner namespace is keyed. The picture's
exercise association is sealed in `meta_encrypted`; no health amount or image
content is stored in operational metadata. Route endpoints, geometry, towns,
distance and starting total are private content inside the existing sealed
measure state. Route award data seals those endpoints, distance, starting total,
and the medal's face, title, detail and destination page. Mapbox receives only
requested places or sampled coordinates,
never a member identity, health total or provider token in a client response.
Route award identity includes the retained leg's position and frozen route
facts. Replacing an unfinished route cannot inherit another goal's award, and
repeating a completed route after a correction cannot reuse the prior leg's key.

The Steps goal picker uses Health's settled, retained days since joining. It rechecks
native session and vault authority before returning a preview or changed wearable
measure and inside each write transaction. On each route, `totalText` shows the
measure's cumulative distance and `walkedText` shows distance on the current leg.
Steps qualifies both estimates with “about”.

Around Iceland uses the same Reykjavík endpoint for the preview, map and save.
Its bank entry supplies the checked circuit length and ordered via coordinates.
The resolver geocodes its start once and requires driving geometry for the loop.
The frozen leg and its completion both retain the route name.

Progress maps resolve two permanent geocodes, one simplified driving route and
eight sequential place reverse-geocodes for road routes. Only the provider's explicit NoRoute
permits a great circle, with no reverse-geocodes or towns; all other provider failures return retryable 503 with
no retry or raw provider diagnostics. Maps use the constant Murph style,
explicit Mercator bounds and two path overlays. Map requests require `size=card`
(708 by 405 pixels, the 354pt 7:4 card at 2x rounded to a pixel) or `size=drawer`
(708 by 640 pixels, the 354 by 320pt drawer at 2x). Free dimensions are rejected.
`Route.map` links the card; `Route.towns` and `Route.drawerTowns` carry coordinates
for their respective viewports. The drawer changes only the map query's size.
Clients display the PNG without cropping. `Goals.route` adds the same town shape
for its card preview, with null crossing dates, and `detail` from the current
measure total and remaining route distance. Ocean previews explain the straight
line and have no towns. These fields are private response-only content, never
persisted. All route amounts use `format.ts`. Maps stream private PNGs;
no map object or cache is persisted. Keep Mapbox attribution visible.
The map handler reads frozen game legs and canonical points, preserves awarded
finishes after corrections, and rechecks native authority in a short database-only
transaction before the image fetch. Preview requests resolve the two requested
places without state writes. The fixed style identifier in `routes.ts` must name
the uploaded Murph style before rollout; the draft placeholder is not deployable.

Deploy the compatible Worker before Web emits Progress storage requests or
purges, after the shared Progress migration. Existing recap producers remain
compatible. Once picture retirement has been used, do not roll back to a Worker
that cannot honor the new resource kind. There are no warm-runner changes.

History keeps `mediaUrls` as stable cache identities and adds optional
`delivery: { url, expiresAt }` to the previews in each person's or group's latest
game.
These use the five-minute `thumb`/`gamethumb` rendition. The HTTP layer applies
the same media-read authorization after history's existing viewer filters,
deduplicates content keys and processes six deliveries at once, outside
transactions. A failed signing request leaves the stable URL without a delivery,
including when an older Worker rejects `thumb`; the app can still request `avatar`
through the media route. Provision `gameface` and `gamethumb` and deploy the accepting Worker
before Web starts signing history with `thumb`. Each six-key batch revalidates
current media authority in one set-based query, including blocks, profile
sharing, reports and visible uses.
At 50 people and six previews this is at most 300
normal Worker calls; a missing object uses two calls and a successful legacy
repair uses four (delivery, legacy read, upload, delivery). Uploader-only batches
need no database reads; a mixed batch needs one, so the
maximum is 50 authorization queries with one database connection at a time.
The single-media route uses this same predicate. History hydration retains its
eight set-based queries (including the database clock and player relation), at
most four in flight, and decrypts task/stake terms, names, labels and visible
entry payloads in the existing batch; recap stories and relationships are not
opened. History uses the same final terms projection as live game views,
orienting pair tasks by viewer seat and using the shared default task for groups,
without any per-game query. The history route
reuses the existing request-scoped root unwrap owner across native auth and
hydration; exact roots are zeroized before signing. Session rows and revocation
are still read on every request. Root-envelope metadata and provider unwraps
remain with the existing batch crypto owner. A card's six independent signatures
share one wave; normal signing uses no database connection, while six concurrent
legacy repairs can each use the existing root lookup/unwrap. A legacy repair also uses the existing
member-root lookup/unwrap once. Older games, local storage, denied reads and
failed signing omit the optional field. History responses are private/no-store;
capabilities are never persisted. No preview ordering or selection changes.

Game Images writes register opaque R2 upload receipts before reading a permanent
opaque deletion guard. Account deletion writes that guard, waits for all receipts
to drain, deletes all creator-tagged provider images (including orphans), then
clears the ordinary R2 pointers. Guard records survive deletion, preventing late
requests from recreating bytes. These are versioned operational metadata, never
image content or capabilities. An ambiguous provider/write result retains its
receipt and blocks deletion acknowledgement until operator reconciliation;
elapsed time alone does not authorize clearing it. Deployment and recovery are
owned by `apps/cloudflare/DEPLOY.md` § Private weekly game images.

The game profile's `not_for_me` array stores the closed activity keys declared in
hosted-execution. `setProfile` replaces it only when supplied; omission preserves
it and an empty array clears it. Profile replies and home `me` always include
`notForMe`; the existing batched profile read supplies nonempty lists to visible
players, bound invitees and history people, applying report and member masks.
Departed players never expose it. The private `my_game_not_for_me` action reuses
the direct reminders port and authority and writes through `setProfile` without
creating a profile. `GAME_TOOL_ACTIONS` owns runtime parsing and signed identity
forwarding; per-action authority remains explicit. The weekly game spec owns the
ideas exclusion contract and deployment floor.

The game profile's nullable `photo_key` references an owned, completed upload.
`PUT /me/profile` accepts partial updates: absent fields remain unchanged, and
`photoKey: null` removes the canonical photo. Initial creation still requires
first name and time zone. Its additive `profile` reply returns the committed
member id, name, zone and `avatarUrl`; `GET /home` includes that same canonical
photo on `me`. Player `avatarUrl` prefers the member's own profile photo, then
the viewer's private contact photo (pending invites use their photo before the
saved label). `PUT /players/:memberId/photo` changes only the viewer's label
photo for an unblocked person they play with, using the existing pair lock and
profile row lock. Upload verification precedes the short database-only
transaction; a subject's own photo prevents setting a private one but never
clearing it. Hidden private photos remain stored for fallback;
`profileAvatarUrl` carries only the canonical photo for shared exports. Profile
reads batch with existing name reads. Media authorization checks the current
profile key and shared game participation (including addressed rematches), then
falls back to the existing entry visibility rule. Public preview shapes stay
unchanged. Deploy the nullable-column migration before Web and the new native
client; old native clients continue sending name and zone without clearing photos.

### Weekly game report, block, and content check

App Store guideline 1.2. `runGameCommand` first runs `game/moderation.ts`, a
small local whole-word check on what players share (first names, tasks,
prizes, dares, words, captions and excuses; never private labels or report
notes): no money in a stake, nothing clearly dangerous in a task or stake, and
no slurs, explicit sexual words or self-harm taunts anywhere. A refusal is
`CONTENT_NOT_ALLOWED` ("This can't be posted.") before anything is stored. It
calls no provider and checks no image; a provider would plug in at
`moderateGameCommand` (photos at post time, before the other player unlocks).

`game_block` (blocker, blocked) hides two people from each other until the
blocker deletes it. Block takes the pair's transaction advisory lock
(`blocks.ts` `lockGamePair`), then every pair game between them in id order: open
and live pairs end `void` (no result, no tickets; an unshaken invite records
`cancelled`, otherwise `blocked`), every pair game between them loses
`chat_container_member_id`, and their waiting `game_lifecycle` receipts are
skipped (`game_blocked`), so the chat funding gate finds no game and Murph sends
nothing more there; `readGameChatState` returns no games for a blocked pair.
Joins, negotiations and addressed rematches take the same pair lock before the
game lock and refuse a blocked pair with `PLAYER_UNAVAILABLE` (only the blocker
hears it was a block). Views treat a player blocked either way exactly like a
player who left (`left: true`, the viewer's name for them, no photo, posts or
days; tickets `left`); the blocker's Home drops those games and tickets and
lists everyone they blocked in `GameHomeView.blocked`. Media reads refuse a
blocked pair. Unblocking changes no game.

Groups retain blocked players and their scoring eligibility. The game keeps its
room and receipts. While a block stands, the room fails authority and Murph sends
nothing there. A block among its current participants also stops game funding.
`readGroupGameNoticeAuthority` keeps talk and challenge from reading the block as
stale. Anything still current sends after the block lifts. Symmetric
`hiddenMemberIds` masks strip post payloads, media, blur hashes and timestamps
before decryption or signing, retaining only aggregate posted status. Recaps are
suppressed for affected viewers. Left viewers cannot fetch new game content.
Group player reports require an explicit member target; entry reports derive the
author, and terms reports target the starter. Reports do not remove score credit.

`game_report` holds one report: reporter, reported member, game, entry,
`about` (post, player, terms), reason, a note and a snapshot of the reported
words sealed under the reporter's key (`game_report`/`note`, `snapshot`), and
the snapshot's media keys. Accepted alert inputs freeze the block flag, entry
kind, invite origin and game id; the alert game id is plain text so deletion
cannot clear it. Reported member, game and entry are `SET NULL`, so
the snapshot outlives the post, the game and the reported account; the reporter
cascades. Reports come from a game (finished too) or, before accepting, from an
invite token. A reported post is hidden from its reporter (`hidden: true`, still
posted and counted) and a reported player's profile photo too, in views and
media reads. After the row commits, `report-alert.ts` emails the reason, the
content kind, the report id and the game id (never words, photos, health
values or who reported) through the operational alert path, to
`HOSTED_GAME_REPORT_ALERT_EMAILS` (else `HOSTED_LINQ_ALERT_EMAILS`), once per
report by idempotency key and at most ten per reporter per UTC day; a failed
send returns retryable `GAME_REPORT_ALERT_FAILED` and the app retries the same
id. Every report kind recovers its stored identity before live visibility
checks, allowing alert retry after blocking or deletion. Legacy receipts without
frozen inputs skip email retries and remain in the Ops queue.
`/ops/game-reports` (ops members only) lists unreviewed reports with their
snapshots, and `POST /api/ops/game-reports` takes down the post (a `removed`
tombstone with its words, summary, blur and media keys cleared, so no one but
its poster can read the upload; hosted image bytes stay until a per-image
delete route exists), ends the pair's games through a block by the reporter,
suspends the reported member (`suspended_at`), and marks the report reviewed.

### Private post replies

`game_reply` belongs to a unique `GameEntry` and its author's `GameProfile`,
with cascades from both. It has no separate game id or player-seat FK. Text
uses the member secure-box target `game_reply`/row id/`text`; voice uses the
existing byte envelope bound to `game_reply:<id>`. SQL enforces text/voice
shape, 1–30,500 ms duration and exactly 32 integer levels from 0 to 100.
The 400,000-byte AAC/M4A cap keeps audio inline. A 365-day pair has at most
730 live replies. Replies follow their post/account lifetime, without a
separate retention clock or external media store.

`reply-audio.ts` walks bounded ISO-BMFF boxes, requires a single AAC sound
track and local sample references, checks chunk/sample bounds and rejects
fragments. Both `mvhd` and `mdhd` enforce the duration cap; `mdhd` supplies
the stored duration. No audio decoder, transcript or model call is involved.

`replies.ts` owns read access and write eligibility. App views, playback,
report validation and push revalidation all use `replyReadAccess`. Visibility
requires the parent entry's explicit masks, two present players, no block,
and no report between the pair in either direction across any game. The
cross-game report rule is reply-only. Creation additionally requires a live,
not-due pair game, the opponent's non-excuse post and an empty unique slot.

`service.ts` seals before the game transaction and writes under the existing
game lock. A content-free `game-reply:<replyId>` event binds actor, game and
entry, so replay after deletion never resurrects content. A different id can
reuse the slot. The independent `game-reply-push:<entryId>` event consumes the
post's one lifetime notification. Terms, parsing and moderation precede replay.
No pair-lock change is needed: a report racing in another game can leave an
unread row, but all reads and the push recheck visibility.

Only app `buildViewInputs` hydrates replies: one batch by entry ids with an
explicit metadata select excluding audio, one pair-report query and the
existing batched text decryption. Shared `loadGames`/`RuleState`, chat state,
recap material, history/share exports and assistant tools never load replies.
The playback route authorizes game, reply and viewer before opening bytes;
responses are private/no-store `audio/mp4` with nosniff. The upload route alone
raises the JSON cap to 600 KiB. See the Weekly Game Replies section for wire
fields and routes.

Deletion emits no event or receiver notification. `deleteEntryReplyTx` also
runs in withdrawal, retake and Ops post-removal transactions because those
paths retain entry tombstones. Physical entry/game deletes and either account's
profile/entry deletion cascade without a new account-deletion branch.

Reply reports leave `entryId` null and uniquely bind reporter and reply.
Their optional `snapshotAudioEncrypted` is re-sealed for the reporter under
`game_report:<reportId>`. The Ops queue selects columns
explicitly, exposes an authenticated audio path and never fetches audio bytes.
Ops removal dispatches to the same locked reply deletion; post score and recap
are unchanged. Evidence outlives the author's account and follows the reporter's
existing report lifetime.

`push-delivery.ts` shares route/session, permission, suspension, APNs delivery
and unregistered-token cleanup with post notifications. It prepares the APNs
provider token before the final subject and route/session checks. The sender
uses the existing hosted-crypto KMS client when `APNS_KMS_KEY_VERSION` is set,
paired with the rotated `APNS_KEY_ID`, and never consults the transitional PEM
in that mode. Signing is shared across concurrent callers and tokens are reused
for 40 minutes. A prepared send cannot trigger a later signing refresh.
Reply claims and
subject checks remain separate. The push body is “Sam replied to your post.” or
“Sam replied with a voice note.”, naming the replier as the recipient knows them,
with data `{gameId, notification: "game_reply"}`. Delivery is one best-effort
attempt after the response, with expiry 24 hours after sending. No lengths,
content, digests or media links enter events or pushes, and names enter pushes only.

Apply the additive migration before Web. This complete reply-aware Web release
is the rollback floor once replies or reply reports exist. Recovery uses a
forward fix retaining reads, playback, deletion and review. No Worker, runner,
assistant or legal-version change is part of this release.

### Daily game reminders

`setReminders` in the game command owner stores profile timing/channel preferences
and live-seat opt-outs in one database-only transaction. A live seat may also have
its own `reminder_minutes`; null follows the profile time. The app's `gameMinutes`
map replaces every live seat's own time, and leaving it out keeps them. The chat
tools send `timeForGameIds` instead: `minutes` becomes the own time of only those
seats (none for an empty list), the profile time is not written, and only those
seats get the minutes choice fact. A direct-chat time with no game sets the profile
time and clears every own time. The separate bearer
settings endpoint keeps Home unchanged; `canText` is false. Push registration
owns `game_reminders` capability, default false and cleared by old game clients.
Wearable refreshes preserve it only for the same address.

The minute lifecycle drain runs `sendDueGameReminders` alongside missed-day
reservation. Each minute it visits one of five member shards in pages of up to
500 profiles. It stops starting new work after 20 seconds, at the drain's
earlier deadline or on cancellation. Each profile contributes its distinct reminder
times. The drain reads up to five due slots concurrently and sends sequentially.

Within each slot, the scheduler reads the member's live seats in pages of 20
until it finds 20 eligible games or runs out of seats. It skips seats with
more than 1,095 own attempts. `reminderOpenDay` combines game rules and score
credit. The profile zone and each seat's effective time define the 30-minute
reminder window. The frozen seat zone defines the player's game day.

For each page of candidates, one indexed lookup checks at most 60 post
notification keys for that recipient and 03:00-to-03:00 game day. A claimed
or sent post alert removes its game before the 20-game limit applies. A known
failed or skipped alert leaves the game eligible. The final projection opens
up to 20 own task fields outside transactions. Only single-game wording
requires the two bounded peer-post and block reads.

The unique `game-reminder:<sha256(member, localDate, minutes)>` event key owns a
daily claim per member and time, regardless of its anchor game. Games at one time
share one push; a game moved after its claim drops out of that push and reminds at
its new time. A fresh projection after the
claim builds task title, body and target immediately before `deliverGamePush`.
That owner rechecks current route, session, permission, capability and expiry.
No retry releases the claim; only content-free outcomes are recorded. The push
alone requests default sound. Deploy the additive defaulted columns and Web
before enabling capability in native clients. No runner change is needed.

### Weekly game post notifications

The posting transaction includes the candidate in the canonical entry snapshot
and claims `post_notification` events under the existing game lock. Unique
`command_key` values hash game, recipient and their real local 03:00 day, with
`:first` and `:completion` suffixes. An old unsuffixed daily claim consumes both.
Routes, symmetric blocks and prior receipts are batched, then each recipient's
applicable claims are inserted together. Both milestones firing together yield
one delivery. Pair milestones always coincide and retain generic copy.
Incomplete live artifacts count; retakes, corrections and excuses do not.

Next.js `after` sends only after commit. Before the one best-effort APNs attempt,
it rechecks the exact route/session, permission, suspension, game switch, active
participation, real day, candidate, reporter mask, block mask and milestone.
Group completion is suppressed if any eligible peer is blocked. A stale send,
crash or uncertain provider result never releases its claims. Recipients are
processed sequentially; provider work stays outside transactions. Every game
push names the other person as the recipient knows them (`readNamesForViewer`:
their private label, else that person's own first name). The name is opened
after the delivery recheck passes, never stored in events, and a failed read
falls back to the nameless wording. No other content enters post pushes; daily
reminders may also include the recipient's own task words. Pair copy continues to derive from permanent
`hasUnlockedDay`; group completion derives from live submitted artifacts.
Missed-day chat uses the separate canonical room collector described below;
it does not create additional push receipts.

`POST /api/game/v1/push-route` uses game bearer admission, allowing free players
to register the existing `companion_push_route` address and explicit alert
permission. The nullable `game_session_id` binds game enrollment to the
registering native session; registration rechecks that session under the auth
owner lock. Revocation makes a late registration inert even if it arrives after
installation deletion. Both writers recheck their native session and serialize
registration of the complete APNs address. A new account releases the previous
owner even when it declines alerts and keeps its existing enabled phone.
Delivery suppresses addresses with conflicting owners. After old Web writers
drain, the contract migration clears ambiguous enrollments and enforces one
member per environment, topic and token. Fresh registration restores delivery.
Legacy wearable-only registrations remain unenrolled. A companion registration
keeps game enrollment only when its installation and complete push target are
unchanged; replacing the address clears the old session binding under the same
member lock.
Both registration routes accept an optional `reopenReminders` boolean, the
phone's "Reopen reminders" switch, stored as nullable
`companion_push_route.reopen_reminders`. A build that predates the field sends
nothing, which reads as on: the game route stores null, and the companion route
keeps the stored value only for an unchanged address. The Apple Health reopen
push (`apps/web/src/lib/device-sync/apple-health-reopen-push.ts`,
`docs/device-provider-compatibility-matrix.md`) is the one reader. It needs no
game session, because its copy is generic and a member whose session expired
is who needs to reopen the app; it marks the push Time Sensitive only for a
route that reported the switch, since only those builds are known to hold the
entitlement. Web must deploy before an app that sends the field: the
registration schemas are strict, so an older Web rejects it.
The sweep checks APNs configuration before claiming, then prepares the provider
token after the claim transaction and before its final eligibility read, using
the clock after signing. Signing failure consumes the claim as a failed send;
neither failure nor supersession releases it.
Companion installation-scoped deletion still owns sign-out. Native
uses the existing notification delegate; the alert's structural game id selects
an authenticated game after refresh. No entry content leaves the game reader.
Apply the additive nullable game-session migration, then deploy Web before
the updated app. Old route writers leave enrollment absent; old readers tolerate
the extra column. Rolling back Web leaves inert enrollment metadata. No game
claim or native session credential is replayed during rollback.

The many-game predeploy migration removes only the redundant roster CHECK and
unique index and adds the ancestry index, retaining the nullable unused column
for old Web functions. Deploy and converge Web before the native multi-game
experience. The postdeploy contract migration drops `live_roster_key` after the
function drain; this derived-pair Web code is then the rollback floor. No data
backfill or new state owner is needed.

### Exact audience group chat

Group chat reuses the pair membership, access, tool, lifecycle, delivery and recap
owners. Creation prepares an exact provider roster using transient handles before
locks, then commits the proven existing room and existing invite receipt, or
returns an explicit response-only `composer: { murphPhoneNumber }`. Composer
retries repeat the handoff without starting discovery or bootstrap. Group games
never produce automatic bootstrap work. Pair bootstrap and #4458 rematches remain.

Ordinary Linq inbound preparation recognizes exactly one invite token from the
configured public origin (including its www/apex alias). Preparation and binding
are best-effort: fixed reason codes contain no contact data, and a savepoint
isolates association failures from ordinary message ingestion. A verified starter
or seated sender can bind an unbound game or replay the same room. Association
never claims invitees; later link messages naturally retry it.

`readGameChatAuthority` owns prepared game-room authority for pairs and groups.
A complete provider roster with exactly one active Murph handle, distinct valid
handles, unambiguous identities and a usable sending line supplies room evidence.
Bound games require a current Linq route and every current player in the room;
extra people and invitation seat numbers do not affect eligibility. An unbound
group needs the exact original keyed audience and cannot change an existing
binding. Pairs remain visible in exact two-person rooms even when unbound or
bound elsewhere; an expanded room needs the pair's binding. Pair rematches
include their invited addressee in the current-player projection. Keys are
computed only for two to ten people; larger rooms cannot claim an unbound game.
Deleting the room owner removes the room and clears the binding. For a settled
group, the departure event records that the game was shared. The exact verified
surviving roster can read its result in another room. Block, suspension and
revoked-consent checks cover verified room members and all extant player IDs,
including leavers.
Unresolved bystanders acquire no account rights.

Runtime funding remains one database-only admission query over at most 32 fresh
resolved participants. Every current player must be present. Expanded pair
rooms require their own game binding, then use that game's pair to retain the
primary room's single allowance beneficiary, just like exact alternate rooms. Funding never proves content authority.

After a chat mutation, tools refresh provider and route evidence and let each
game's authority decide the response projection. They do not compare the old
and new whole room. Player lists use game players; a room with no games still
exposes verified profiles for first-game setup. Pair lore can contain app-only
recap details, so its fingerprint remains private to the exact pair audience.
Pair recap and missed-day text retain that boundary at final dispatch, even
when queued before a bystander arrives. App recap generation remains available. Group lore
keeps its original audience key. Legacy non-multiplayer tools stay exact.
Group lifecycle context carries its bound room. Roomless notice lookups remain
pair-only. Pair room reuse selects only pair games and deliberately lets a new
pair game inherit its established room even after bystanders join.

Approval matches an addressed invitee by memberId or verified contact read keys
and calls ordinary join, including legal and profile prerequisites. Unaddressed
bearer acceptance remains app-only; a link joiner must be present in the room
for its game to remain available there. Shared names, tasks, progress and scores describe remaining players
only; invitees without any player row appear as a pending count. Departed seats
cannot rejoin. Kickoff is withheld once anyone has left. Private labels never
leave the starter.

Group recaps use remaining players, excluding leavers from authored evidence.
The cohort requires at least two remaining identities and no departure at or
after settlement, for reads, enqueue, sealing, delivery and regeneration. Recaps
exclude private material and are withheld if any report makes sharing unsafe.
They read the bounded eligible-author room transcript and authorized game lore
for callbacks about eligible memberIds only, never featuring leavers or unjoined
people even inside another player’s words. Duplicate first names receive numbered
labels. Every eligible person gets one kind superlative. The hard shame validator rejects
clearly negative labels while allowing praise such as “never missed a day”; the
prompt permits naming eligible players from returned evidence, but forbids shaming,
body or weight jokes, and nudging someone through another person. Lifecycle messages and recap links
are text-only, so unjoined relatives cannot receive player media attachments.

Group lore lives in the room vault at `games/lore-<fingerprint>.md`. Its key is
32 hex characters of SHA-256 over `murph-group-game-lore-v1\0` plus the stored
`game.audienceKey`, so joins, departures and Same again preserve continuity,
while a new audience gets a separate notebook. Pair keys remain unchanged;
immutable `maxPlayers` selects the namespace, never player count. Both live
read paths offer lore only with a live game and one common key across every
returned game, including invited and settled games. Audience keys stay Web-only.
Group lore records room conversation and shared state only, with memberIds beside
person names for durable attribution; IDs never enter messages. Group recap
policies carry `loreAccess: "read"`: the runner rejects replacement, then after
an accepted save appends only `Chat line used: <canonical bare chatLine>` from
the sealed/replayed recap, once, trimming oldest lines to the 64 KiB limit.
App-only captions and photo details never enter that room chat line or lore.
Pair recap lore writes are unchanged. Group missed-day turns may replace their
original-audience notebook because their input contains only shared state and
room conversation. They retain stable member IDs beside names, roughly 200 lines
within the existing 64 KiB bound. Mixed pair/group batches never merge notebooks;
ambiguous group audience digests withhold the turn. Deploy compatible runner
readers before Web emits group lore or missed-day policies, keeping group
admission off. No migration or old-file import is needed.

New runners opt into group responses through the signed `gameMultiplayer=1`
query parameter on the existing tool route. Unmarked runners retain pair-only
responses and writes, including two-person games whose immutable maxPlayers is
10. New runners accept old pair responses; old Web ignores the query parameter.
For the original multiplayer contract, deploy Web first, then the Cloudflare
runner bundle; old warm runners remain pair-only. Group lore requires the
runner-first order above. Keep group admission off. Ordinary read guidance composes
shared setup and the native-choice poll once, then pair and group consent/change
rules for every mode present, including settled games. Immutable maxPlayers selects
the rules for the chosen game. A fresh two-human room creates a pair; Same again
keeps the previous group identity. Invited group edits belong to the starter; live
edits use the existing majority path. Start now remains a separate majority
change when canStartNow is true; these asks never accept invitees.
Never nudge someone through another person or infer unavailable evidence.

Group Same again copies canonical defaults and sparse overrides after remapping
the new starter to seat zero. `effectiveTermWords` selects the latest encrypted
word version at or below the structural revision, including scalar-only edits.
Web compares default task, effective assignments by original identity, prize,
schedule, duration and check-in kind; the requested start date is stated separately.
Only compact shared differences leave Web. Private assignment changes are generic.
The invitation and its `require_game_rematch` policy carry the canonical terms
revision. Publication and final egress lock the game and reject a different
revision, including a date-only edit. The same `game-rematch:<gameId>` receipt
and mailbox remain the sole owner; stale work never gains another event key.
After delivery, a fresh read showing changed terms requires fresh individual
agreement; hidden task changes direct each person to their private invitation.

Deploy compatible policy readers and the Web rematch-authority acknowledgement
before emitting revision-guarded group invitations. The runner requires that
acknowledgement on every rematch send, including two-human group rooms; older
Web cannot silently bypass the guard. Older runners reject the unknown policy
before generation. This temporary egress floor also pauses pair rematch sends
against older Web; compatible pair API bytes and current pair behavior are
unchanged. Retain compatible readers and egress through rollback while envelopes
exist. Unknown lifecycle templates remain excluded before drain limits.

Kickoffs share the optional reminder offer. Only a strictly earlier live game
in the room suppresses it; simultaneous starts each offer, and settled games
do not suppress. There is no reminder claim or coordinator. An offer schedules
nothing. An ordinary explicit request saves only that requester's game ID, member
ID, local time, timezone and bounded duration through existing automations. Each
occurrence requires a successful scheduled read, that exact game's live status
and the requester in its current players, then derives their name and task.
Ended, departed, unavailable or missing targets stay quiet, without substituting
another game.

Group cancellation is starter-only before any check-in while not due. Its
existing lifecycle receipt owns the one room announcement, including live games;
a successful bound-chat cancel produces no second ordinary confirmation. Group
change-resolution notices and missed-day batches retain their separate delivery
workstreams. A group batch must use the same room authority at publication and
final egress, and writable lore may contain only room-visible evidence. The
guarded batch path is described in the missed-day delivery contract below.

### Weekly game chat changes

For pairs, chat setup extends the existing `update_game` operation union with `create`.
`runGameChatUpdate` maps stable member-keyed tasks onto creator/invitee seats,
requires both existing GameProfiles, then calls the ordinary `createGame`
command with trusted exact-pair context. It creates both seats in `negotiating`,
without pendingChange, private labels or a duplicate lifecycle announcement.
The creator has agreed; the other person's initial `approve` carries
expectedTermsVersion instead of proposalId and translates to ordinary `join`.
Counters still use propose/respond; whole-game refusal uses cancelInvite.
The existing join/negotiation helpers own locks, cap, chain admission and kickoff.
Creation checks gameId again under `lockGamePair` before admission, so concurrent
retries do not consume another slot. No new stored state or native wire field.

Signed message authority and exact provider membership are checked before and
inside the write. Exact-pair reads may return no games; create is the only write
allowed before a game exists. Task/stake moderation and app rule validation remain
shared. Pair chat retains its existing legal behavior; group chat applies the
same current-terms check as the app. A native poll can
settle a shared choice, never consent; the game tool owns the short setup/poll
guidance and the generic challenge fallback explicitly defers to these tools.
Only brief setup/poll triggers enter the initial tool catalog. The engine appends
the full setup guidance to each successful accepted-input read_game result,
alongside GAME_SELECTION_GUIDANCE when several games are active. Within one
provider turn each rule block is appended once; a later read points back to it,
and a context compaction resets that. The model's copy omits lore keys, stake
keys, finished games' days, asks and controls, and days not yet started; a write
result shows only the game it acted on, without days. Recap reads
remain isolated and retain their own memberId-keyed superlatives contract.

Reads request `includePlayers: true` and receive two profile references for pairs
or up to ten for capable groups, plus isSender for task ownership. Existing membership model results strip identifiers
and room memory is not an identity roster. Unmarked game responses retain their
old strict-reader shape. Deploy Web first; remove this transport marker only
after old readers/warm runtimes drain, as specified in weekly-game deployment
notes. Unmarked runners stay pair-only; group readers use the capability boundary
above. Pair GameView remains unchanged.

Exact-pair discovery also includes unexpired addressed app rematches, with the
creator seated and the known invitee unseated. Authority compares their combined
identities before and inside mutation. Only the invitee can approve via join;
a chat counter maps to the app’s negotiate command with chat-origin delivery.
Unaddressed bearer links remain app-only, and unseated invitees cannot cancel.
The old strict reader already accepts this invited/one-player shape.

Invitees may submit a concrete counterproposal through `negotiate` instead of
accepting the original terms. The game enters `negotiating`, occupies one of the
pair's ten open slots,
and has no player Day 1 or posting obligations. Only the other player's approval
activates it. Default Day 1 is calculated at approval, while an explicit later
date remains honored. Cancelling or declining a proposal does not accept the
original challenge. The original invite expiry bounds abandoned negotiation and
releases that game's slot.

The HTTP negotiate command accepts exactly one concrete change or a cleaned
1–500 character talk note. A pair note claims the invitee's seat with status
`negotiating` and no pending change. Groups accept only notes on this route and
never join, bind an invitation, clear a proposal or change calendars through Talk.
Their v2 event adds invitation seat and current terms version. Member locking and
missing/suspended revalidation precede the game lock; profile, addressed proof,
room presence, state and quota are rechecked under those locks. The shared
addressed-invitation primitive prefers direct binding, then the lowest verified
unbound seat; join retains its separate bearer fallback. Accepted events spend
one note per actor and invitation seat, at most nine per game, even after redaction.
The `talk_requested` event contains this acceptance metadata and the
author-owned encrypted note, bound to `game`, the game ID and
`talk_note:<proposalId>`. The event uses the ordinary
`game-change:<gameId>:<proposalId>` replay key. Shared-word moderation checks
abuse without treating an objection as a proposed task or prize.

`game.pending_change` is one versioned structural proposal serialized with the
existing game row lock. Ordinary day boundaries alone do not expire an edit;
a requested group start date must remain exactly eligible. Acceptance derives
`fromDay` from the furthest-ahead player under that lock, retaining earlier terms
versions. App/shared pending views derive `effectiveFromDay` at read time.
Impossible approvals clear the proposal and record `change_expired` with a
plain reason before returning the error; an existing bound room receives one
`game_change_expired` lifecycle receipt keyed by game and proposal. Generation
uses the immutable reason and dispatch verifies the resolution event and room
authority. The keyed resolution reader is shared by generation, recovery and
egress, including historical group outcomes after settlement or voiding.
The database-only current-change reader uses canonical `loadGames` rule state.
Final proposal dispatch claims lock the game through the provider fence, so a
claim serializes against votes, departures, posts and joins. A claim committed
first may still deliver after a later mutation. Provider and crypto work stay
outside game locks. This path never discovers or bootstraps a room and remains eligible
if the game ends before its notice drains, under existing post-game funding limits.
 `game.chat_container_member_id` references its primary outbound
room; delete clears the binding. It is not a read or mutation permission. App `POST /api/game/v1/games/:id/changes`
records the proposing player and expected terms version. Signed group dynamic
`read_game` / `update_game` actions share the existing group-tool transport.
For accepted-input actions, the Web bridge resolves the actor from an accepted
group mailbox message, then revalidates runtime identity, exact route and game
participation inside the game mutation transaction. Verified scheduled
invocations may read the exact two-player group's shared game state without an
actor; writes still require accepted-message authority. The model interprets
agreement; it cannot choose an actor.
Approvals and declines are unavailable through public app routes. A proposer
can cancel through `DELETE /api/game/v1/games/:id/changes/:proposalId`.

The shared read projection decrypts only the agreed words and each player's own
profile name, never the personal GameView. Fresh provider rosters must contain
exactly the two verified player identities and Murph. Unbound discovery ranks
at most 20 exact-pair local candidates by latest `conversation.message` mailbox
receipt (`createdAt`), then nonblank group display name, then room creation date
(newest first). The existing member/kind/created-at index serves the one-row
activity projection; no message payloads or participant observation timestamps
are read for ranking. Provider verification still decides eligibility, and a
bound room is never silently replaced. `chat-membership.ts` also admits a fresh
exact same-pair room independently of that binding. Accepted-message actor proof,
local pair revalidation and the canonical game lock still fence every mutation;
the model cannot name another actor or move the primary destination. Discovery
returns all ten possible negotiating/live games before filling remaining room
with up to five recent settled games, within the existing ten-game transport
limit. Shared reads expose IDs and task words; every mutation requires an ID.
Multi-game responses instruct Murph to act only on the one game a move can
apply to and otherwise ask once, naming only the candidate games. Single-game
instructions and responses keep their existing form.

Task and stake proposals prepare the next encrypted `terms_words` envelope outside the
transaction, and compare the original envelope plus terms version under the
lock. Pending JSON retains structural stake keys and task-change metadata, never
plaintext task or stake words. Agreement atomically publishes both structural
terms and their prepared encrypted words. Public projections decrypt in one
bounded batch and never expose the stored envelope. Task changes take effect on
future days; a new prize or dare replaces the old one for the whole game and
needs no future unstarted day. The other player's approval is the consent;
`stakesApplyToWholeGame` stays accepted on the wire but is not required.
Settlement intentionally retains its existing latest-stake whole-game semantics.

The negotiation migration widens the game status and pair-reservation CHECKs.
Compatible runtime schema readers must deploy before Web emits negotiating or
extended pending-change data; enable expanded assistant tools only after Web can
apply those fields. Native uses `supportsNegotiation` on an invite and additive
`canEditTasks` / `canEditStakes` controls, preserving old-client acceptance.

Whole-invite cancellation records `cancelled` under the game lock and uses
`endGame` to clear pending changes and release the slot. Home derives its
exclusion from that event; ordinary expiry remains visible. An already bound
chat gets a `game_cancelled` receipt keyed `game-cancelled:<gameId>` without
bootstrap or discovery. The existing funding query admits only that bound room
while its receipt awaits generation/dispatch, capped by the existing seven-day
post-game window and existing room allowance. No personal or alternate-room
access is added. The provider-dispatch authority requires the void game,
cancellation event, bound room and original two-player audience.

Agreement atomically reserves an `awaiting_generation` row in the existing Linq
delivery table, keyed `game-started:<gameId>`. App `change_proposed` events,
including initial invite negotiation, reserve the ordinary
`game-change:<gameId>:<proposalId>` identity. There is no separate negotiation
intro. The app schedules proposal, Talk and rematch delivery with Next `after`
once the write commits; it does not await provider work before returning the
accepted state. Outside a request, the caller awaits that same work. The existing
lifecycle sweep recovers interrupted delivery. Pure database-to-rule conversion
lives in `game/row.ts`, so Talk and reminder readers do not import the command
service just to construct rule inputs. Chat-origin proposals instead store `origin: chat` and
`deliveryStatus: conversation`: Murph's ordinary turn asks the other player,
without a second backend notification or any claim that its reply was delivered.
App notifications use shared instruction builders and `require_send`, not exact
hardcoded announcement text. Cancelling an app-origin request whose delivery
was queued or sent reserves `game_change_cancelled` in the same locked game
transaction. Its lifecycle source reference contains the game and proposal ids;
its per-proposal delivery key prevents duplicate announcements. Unfrozen cancellation
receipts retain the bound room's game-funded access. An unconsumed cancellation
blocks another bootstrap wake until the room attaches; the waiting proposal then
uses the ordinary routed delivery. The existing
drain and bootstrap support live and negotiating games, and dispatch revalidates
the exact room, two-player audience and immutable cancellation history. Pending,
failed and chat-origin pair requests do not reserve a cancellation notice. Groups
announce cancellation of a conversational ask when cancelled outside its bound
chat. App deciding votes reserve `game_change_resolved`; bound-chat replies
suppress that extra outcome. All group producers and final egress use
`readGameChatAuthority` without pair discovery or bootstrap. Keyed outcomes
describe only the resolved ask, with shared canonical task disambiguation and
neutral departure reasons. Updated Web receipt readers are the rollback floor
once these new receipts exist; deploy Web, then runner, then iOS with production
group admission dark. Cancellation
never changes the agreed rules or starts a negotiating challenge. Started context offers optional first-few-days
reminders without scheduling them; later opt-in must read current rules.

Talk reserves `game_talk` with delivery key `game-talk:<gameId>:<proposalId>`.
Legacy pairs retain game-only source references. Group references include the
proposal ID; the reader reconstructs and verifies the hashed delivery key before
loading the exact `talk_requested` command event and author. It never chooses a
game's latest or first group note. Pair currentness remains an unexpired
negotiating pair; a later proposal does not stale its note or replace its frozen
bootstrap. A group note remains current in invited/live games when its author is
still an addressed, profiled, active, verified unseated room member, its seat is
free, its terms match and the game is not due. Another player's join alone does
not suppress it. Author join/departure/deletion, changed terms or game end does.
Both publication and final claim use the same game-locked currentness validator.
Web builds the instructions before publishing, using only the consenting author's
profile name and submitted note. This deliberate disclosure never includes
private invitation labels, task overrides or a personal GameView.

App views derive the author's `talkDelivery` from accepted events and receipts;
capable group invite previews compose it after open/used/expired availability.
Leavers retain null/404. Group `canTalk` is false once quota is spent. Account
deletion redacts exact author-bound note fields before anonymizing actors and
skips their unsent receipts without mutating unrelated proposals or recaps.
Acceptance metadata remains the quota owner. SECURITY.md records the existing
room-owned mailbox/pending-copy retirement gap.

Deploy complete Web readers, sweepers and builders with
`MURPH_GAME_GROUPS_ENABLED=false`, then the runner guidance, then iOS. Enable
admission only after every Web reader understands the format; the old known-template
sweeper would skip compound Talk references. This Web reader is the rollback
floor after the first group receipt: use forward fixes to stop admission while
preserving readers/recovery. Both runner directions retain the existing signed
multiplayer capability, game schemas and require_send policy; no new operation
or notification discriminator is introduced. Production admission stays dark.

`chat-lifecycle.ts` drains one due intent and one frozen recovery per existing minute
onboarding sweep. Discovery makes at most twenty serial 3-second roster reads
plus one 3-second recheck; frozen recovery uses at most a 10-second create and
a 3-second roster read. This caps provider waits at 76 seconds within the
180-second route budget, leaving time for database, crypto and sibling work. Queue publication and `generation_queued` transition share one transaction;
failed first signals are recovered by re-signalling the exact unconsumed mailbox
pointer. Once consumed, the runtime and ordinary outbox own retry. Proposal
recovery compares the current proposal's hashed key, and retires superseded work.
A skipped, empty pre-generation receipt owned by that container returns terminal
unavailable so its ordered runtime wake can complete and release successors.
That exception requires the original lifecycle reservation template and no
sender, payload or provider receipt evidence; frozen effects keep their existing
reconciliation contract.
Provider lookup and encryption stay outside database transactions. Existing-room
delivery rechecks the primary route, shared game-room authority and source before
provider dispatch. Pair and group notices carry the same prepared room evidence;
final database checks retain restrictions on every resolved participant.
Only that validated game notification bypasses iMessage inactivity; other route,
runtime, health and dispatch fences remain authoritative.

Primary-room binding and bootstrap creation take the pair advisory lock before
the game lock. A concurrent game reuses the established room, even before its
provider route attaches. Current per-game pending mailbox work and frozen
receipts serialize that shared room's first provider create. Funding selects one
bound eligible game through indexed player rows, preserving one allowance for
primary and alternate rooms regardless of game count.

The missed-day sweep shards and keyset-pages bound room identities, completing
each room before claiming. A group room makes no provider or audience read
unless some candidate game is due by its own horizon. The room's horizon is the
latest of its games', so this gate can add a read but never lose a claim. Once
read, a group room proven unsendable claims nothing and logs one fixed-reason
warning, and the sweep continues. Nothing is recorded, so its next shard visit
inside the window retries. A result that proves nothing about the room still
stops the pass and reaches the cron's `cron_failed` diagnostic: a route that
cannot be opened, an unreadable provider response, a failed provider read or a
database outage.
Pair-only timing, event identities and copy remain
unchanged. Canonical miss-run derivation supplies both single-game and combined
messages, excluding incomplete artifacts, any-N days, open/off days, pre-join
days, leavers and unjoined invitees. A vanished canonical miss suppresses the
pending notice instead of fabricating evidence.

`group-missed-day.ts` collects at most twenty games (ten pair and ten group),
detecting overflow before any claim. Immutable `maxPlayers === 10` selects group
behavior even with two players. For each missed date, the room cutoff is the
latest next-day 9am among all eligible scheduled game/player slots in their
frozen zones, including people who posted. The inclusive two-hour window starts
at that cutoff. Mixed pair/group rooms use this horizon; the pair path cannot
claim earlier. The shared reservation function derives distinct pair locks from
bound live and recently settled pair-game rosters, takes them in stable order
before game locks, then consults immutable pair and group delivery hashes.
Room size does not affect the lock or receipt identity. One `game_group_missed` receipt keyed
by `game-missed:<roomId>:group:<firstMissedDate>` survives quiet, retries,
settlement and uncertain sends.

The encrypted mailbox policy `game_group_missed_check_in` freezes room/date,
at most twenty game IDs and terms versions, each full remaining-player set and
canonical misses, and the original group lore digest. The same-day transcript
is read at preparation and includes remaining-player authors only. Preparation decrypts public names and their task words outside
transactions; private labels, unjoined overrides, captions and media are absent.
Publication and final egress acquire contributing game rows in ID order, reload
structural evidence, and call `readGameChatAuthority`. These locks span
mailbox publication/receipt advancement or the existing provider-dispatch claim.
Any new departure, corrected miss, terms/binding change or unsafe audience
suppresses frozen output. Historical departures before the snapshot are valid.
Chat never suppresses a check-in. Whether a player's words already cover a miss
or a task is the model's call from that transcript, and it may stay quiet. A
message that lands after preparation is not in the transcript, so that person
may still be asked. The policy's `conversationLaneSeq` is retired: Web writes
`"0"` until every runner accepts its absence. The daily claim remains consumed.
Recovery reuses the exact mailbox pointer and room batch, never an arbitrary game.
A pair or group check-in retries while fresh. Two hours after its receipt was
created it ends, whatever held it up and without a provider read: an unpublished
receipt is skipped unless its mailbox item already exists, and a published one
leaves the sweep without being skipped. Final egress refuses either past the same
deadline, which also bounds outbox retries.

`evening-check-in.ts` independently validates each candidate game against one
prepared room audience, then reuses rule state and lifecycle publication for
pair, group and mixed rooms. It does not inherit morning lore eligibility. The five-minute room sweep
stays inside the minute drain's budget. Current players must be in the room,
and only their current profile zones gate the latest scheduled 8pm horizon; posting and
per-game opt-outs affect the addressed set only. One `game_evening` receipt per
room/date owns the claim, with the room as payload owner. Its immutable event
key survives delivery metadata rewrites and identifies each of the previous
three accepted evenings for the unanswered-send pause; a text in the room or a post in its games since the third ends it. The encrypted
`game_evening_check_in` policy freezes addressed game/day/member sets, terms
versions and expiry. The bounded same-day transcript is read at preparation.
Publication and dispatch recheck the frozen game witness under game locks; an
expired or changed witness is stale. New chat is not a change, as for the
missed-day notice. Recovery
signals an existing mailbox item without replacing it. The runner parses this
policy and allows a skip, with no game host tools or lore. Egress checks the
90-day inactivity pause separately after validating evening currentness.

Private game reminders reuse the signed group-tool transport for a direct-only
`my_game_reminders` request. The runtime member and accepted direct input own
authority; Web returns only that member's live tasks, schedule, status, peer
first names and reminder settings. Native clients PATCH `/api/game/v1/me/reminders`
with one changed preference: `{push}`, `{text}`, or `{minutes}` for the profile,
`{gameId, on}` or `{gameId, minutes}` for one live seat. Times are local minutes
since midnight; a null seat time restores the profile default. A profile
`{minutes}` moves every live seat to that time, as the app's top time and chat do. Build 120 reads
the full model with GET and saves it with PUT. The server stores a digest of the
returned preferences per authenticated session. A missing or stale read returns
409 and requires a fresh GET before editing again. A successful replacement
advances the session digest. Chat tools apply scoped edits under the same
profile lock. `canText` additionally requires the private-reminders flag,
remaining AI access and usage, and an already deliverable direct thread; the
game never grants a private conversation. A per-seat `reminder_every_day` option
changes count-game reminder urgency without changing posting eligibility.
Both tools' `reaches` says `text` only when a selected game would get the
private evening text: it has no group chat, or its players live hours apart, so
no room check-in covers it. Otherwise the reminder at the member's time is the
push. The runner shows the direct tool's result in words: each game's own time, named
weekdays, and `everyDay` only on count games. A group `set_reminder` time changes
only that chat's games.
Saving choices records the ordered per-seat facts first, then updates the member's
live seats in one parameterized statement with the same live receipt predicate.
Choice arrays determine assigned values rather than row-lookup membership, so a
large choice list does not become a repeated bitmap-index probe. Omitted cadence
preserves its prior value; newly admitted seats without a choice fact are untouched.

The minute drain reserves one `game_private_evening` receipt per member, local
date and effective reminder time (`game-evening-private:<member>:<date>:<minutes>`),
one hour after that time, for that time's open games no room check-in covers. The
unanswered pause reads the member's published private-evening wakes from 28 days
and their receipts by idempotency key, since dispatch rewrites a receipt's template
and source. After its 30 minutes, unsent work is skipped and published work leaves
the lifecycle sweep. Its typed policy freezes game/day/terms; publication and
egress recheck text consent, access, the witness, expiry and unanswered-evening
pause. A new direct message does not stop it. Each player's live-game activation copies
opt-out, cadence and own time from validated lineage or the latest exact cohort, then
records an idempotent activation event. A new-person or changed-rhythm offer
gets one `game_private_kickoff` receipt per game and member. It waits overnight
until 09:00 local, expires 24 hours after start, and rechecks live seating and
private text eligibility at publication and dispatch. Both notifications are
output-only, allow a skip, and remain subject to the 90-day pause; ordinary
direct replies use behavior-followthrough and the direct tool.

The minute drain handles up to ten lifecycle receipts a pass, four at a time. It
takes the oldest due receipt of each chat before applying that limit, so a chat
with a long backlog takes one slot and hides no other chat. That query reads
every due row, so its cost grows with the backlog. A receipt's chat comes from its
game's binding, or the room in a group check-in's reference, because the room owner
is unset on most receipts until they publish. Every receipt with no known chat
shares one slot.
Claims stop 90 seconds of real time after the drain starts, counting the
missed-day sweep, so the drain ends inside the 180-second cron it shares with
Stripe reconciliation. A claim leases its receipt for 180 seconds from the actual
claim time, the cron's maximum, until its first status transition: publication
replaces the lease with a 60-second recovery timer and provider acceptance clears
it, after which the mailbox item and frozen provider identity contain any repeat
work. A receipt that fails before then retries about every three minutes. Frozen
recovery handles one receipt a pass under the same budget and lease. Each failed item logs one diagnostic with its template and a fixed
code. Ten a pass is about 600 turns an hour. A burst publishes at that rate
because older receipts go first, but each notice also costs a recovery turn, so
sustained capacity is about 300 notices an hour. A check-in backlog that cannot
publish within its two-hour deadline, about 1,200 receipts in a burst, expires
rather than sends late. A single chat still moves one receipt a pass, so more
than about 120 older receipts in one chat expire that chat's own check-in.

The isolated runner exposes only lore and quiet tools and returns text or skip.
It omits individually explained misses, stays quiet if all are explained, or
names all remaining qualified people and missing tasks/date in one warm line.
No shaming, body/weight jokes, demands for explanations or indirect nudges.
Old runners reject the strict policy before generation; old Web rejects the
room-based event even for two-human groups. Unknown templates remain excluded
before drain limits. Deploy shared readers and runner before the Web producer;
the compatible reader/egress release is the rollback floor once envelopes exist.
No migration or backfill. Rare kickoff, proposal, cancellation, rematch and recap
notices stay per game, as do existing daily push receipts.

For a new room, `chat-bootstrap.ts` prepares a real group container and mailbox
without a provider thread ID. The group runtime generates one first message.
The engine gives this formatter the first-message URL constraints. The signed
callback applies the same pure Linq text preflight as provider creation before
claiming line capacity or freezing anything. Invalid output can regenerate on
the existing event; task and stake words remain unchanged. Once a provider effect
may have begun, corrected text can never replace its immutable frozen request.
A signed host-only callback freezes its exact text, players and sending line in
the same encrypted delivery receipt before provider creation. An uncertain result
replays only that frozen request and idempotency key, never a new group identity
or newly generated text. After acceptance, route attachment, participant ownership
and matching proposal sent-state commit together. A second lifecycle event waits
while an earlier frozen create owns that room. Bounded frozen-receipt recovery
repairs provider-accepted but unattached routes independently of a model wake.
The nullable `bootstrap_route_attached_at` marker commits with route attachment;
a partial pending index excludes completed and skipped receipts without
rewriting provider status. Apply this additive column/index before Web and
retain them through rollback until new work is drained.
The engine binds the same group session to the real provider route, preserving
the kickoff context for the next reply. No creator personal runtime is used.

Apply additive database migrations first. Deploy compatible hosted-execution
parsers, runtime/engine notification consumers and Web callback consumers before
enabling bootstrap producers; refresh warm runtimes before producing the new
route kind. Old parsers reject it safely but cannot execute it. Rollback cannot
remove these consumers while bootstrap work remains queued or frozen.

Canonical member access can grant a synthetic group room access through its
eligible two-player game, including negotiation. Both players must remain unsuspended and must not have
withdrawn health-data consent; feature flag/allowlist remain authoritative. The
room consumes the ordinary group usage allowance, without granting either player
personal AI access. An eligible alternate room uses the same primary allowance;
its server-owned funding beneficiary is frozen with invocation admission and
usage receipts, while the source conversation remains the reply destination.
Changing rooms cannot create a second included budget. Paid or independently
sponsored groups retain their existing allowance owner. Apply the additive migration and compatible Web first, then
deploy Worker/runtime consumers and refresh warm runtimes before native proposal
writers. Old Web rejects unknown game requests; old transport response parsers
reject new responses without replay, even if new Web already applied an update.
Do not roll back those parsers while new game tools are active. Old warm runtimes
have no game tools until refreshed.

### Shared game progress and chat photo imports

Shared game reads use canonical `loadCurrent` maintenance and frozen settlement
results. The dedicated metadata projection reports a fourteen-day status window and grouped
ticket obligations without decrypting entry words or returning media. Candidate
games remain bounded; the existing maximum duration, attempts and stake counts
bound entries and ticket reads. Actor-specific photo introduction state is read
only for the host-resolved accepted sender.

`game_profile.chat_photo_introduced_at` and `chat_photo_offer` own the once-per-
member introduction and its versioned exact selection. The latter contains
only structural source refs, room/game/day identity, expiry and resolution ref;
no image, message text or provider URL is persisted there. Offer and dismissal
writes revalidate accepted sender/runtime authority in the transaction. A
consented save selects the immutable original accepted Linq attachment ID and
MIME type; canonical mailbox payloads deliberately omit download URLs. Offers
perform no provider lookup. Saving refreshes the locator through the bounded
Linq SDK boundary outside the transaction, verifies its exact ID and MIME, and
keeps that locator request-local. It rejects other senders/rooms/days and
downloads at most 20 MiB, the runner's Linq bound, from the fixed Linq CDN with
redirects disabled. A chat photo is the full camera file (a 24 MP iPhone JPEG
is 5 to 10 MB), while game media holds at most 4 MiB, so JPEG is re-encoded
like an app upload: upright, at most 2048 px on the long edge, without camera
metadata such as location. Prebuilt sharp cannot decode HEIC, so HEIC passes
through only when it already fits. The result is stored through the canonical
member-owned private Cloudflare Images path outside the transaction. A failed
import logs one fixed reason code, never a locator or bytes. No model-controlled URL,
member ID or raw filesystem path crosses this tool boundary. Ordinary `runGameCommand(post)` owns the write and checks the
expected day/replaced entry under its game lock. The source-derived entry ID
makes retries idempotent; a historical withdrawn source is never reported as a
new save. The current approval and stored implicit selection are checked again
before mutation. Compatible runtime consumers and the nullable profile migration precede Web
producers; no native photo UI or ongoing game-host behavior is added.

The next game rollout prepares runtime consumers before enabling new Web
writers. Compatible readers accept negotiation, expanded shared progress and
results, photo outcomes, and conversation-owned proposal delivery while
preserving existing payloads. This does not advertise the new model tools.
An admitted route-less group notification may carry `gameChatBootstrap` and a
`bootstrap` delivery destination. The runtime validates the exact game event
and group identity, then injects a host-only signed callback through the
existing group control transport; conversational tools cannot invoke it.
The Web delivery receipt remains the provider-effect owner. Its accepted real
route rebinds the generated notification's existing assistant session, using
the same blinded identities as ordinary Linq ingress, so the first reply sees
the kickoff. Recovery reuses accepted text without another generation or
ordinary outbox send. Deploy these consumers and refresh warm runtimes before
Web emits bootstrap notifications or expanded game responses. Do not roll
back the compatible consumers while those writers remain active.

Device transport retirement: Junction is the only configured hosted device provider. WHOOP, Oura, Strava, and Garmin source descriptors, normalizers, stored record labels, and wearable query filters remain. The local daemon and direct WHOOP/Oura/Strava OAuth/API transports are retired; companion ingestion and Fitbit migration are unchanged.

All workspace packages are private. npm publishing and tag release automation are retired. Hosted runner distribution derives its CLI workspace dependency closure from the CLI manifest; package file lists remain runtime assembly inputs. Host Support retains the protected Release checks (ubuntu) status and existing coverage matrices.

# @murphai/assistant-engine

Workspace-private headless assistant execution runtime for Murph.

`@murphai/assistant-engine/managed-automations` exposes
`getMurphMaintenanceAutomationIds` from the existing managed seed owner without
entering through the engine root barrel. The root export remains available.

This package owns headless assistant execution and assistant-specific tool surfaces. That includes the assistant turn runtime, Codex app-server provider execution path, direct CLI prompt/bootstrap guidance, assistant state/outbox/status/store surfaces, assistant automation, and input/tool integration points for the daemon and hosted runtimes.

Neutral vault services live in `@murphai/vault-usecases/vault-services`, and inbox service composition lives in `@murphai/inbox-services`. `assistant-engine` consumes those owners instead of owning their factories. Canonical writes still terminate in `packages/core`. OpenAI target normalization and hosted configuration utilities are owned by `@murphai/operator-config` and consumed here directly.

Murph assistant execution supports OpenAI models only. Hosted configuration
exposes model and reasoning choices; there is no provider selector or custom
endpoint. Local execution explicitly selects OpenAI even when the saved target
omits a provider, and rejects local OSS mode. OpenAI API, ChatGPT subscription,
and synthetic local-test transports retain their existing execution boundaries.

## Usage record identity

Foreground X search keeps one three-provider-call budget for the accepted
assistant turn, including group reconsideration requests. A new native provider
request does not reset that budget.

Foreground turns reserve the primary usage ordinal before starting each provider
request. Streamed child usage, returned tool usage, and reconsideration requests
share that turn's existing ordinal allocator. A child can settle after its parent
returns or after reconsideration starts without reusing another record's identity.
All records retain the original turn and accepted-input attribution. Single-request
notification and Ask continuation turns keep the provider's local ordinal sequence.
The immutable hosted usage ledger and pending-settlement guard remain authoritative;
this producer rule neither rewrites historical usage nor clears failed settlement.

Recap show notifications request Flex on GPT-6.1 Sol. The existing session store
holds one unbound execution session per recap event: `createdAt` anchors its
twenty-minute capacity budget and `codexResume` retains the native thread through
workspace checkpoints and rollout pruning. The room session still owns context,
transcript and delivery; the execution session has no route binding. A retry
resumes that thread or uses canonical recap recovery if continuity is unavailable,
without starting another provider thread. Flex capacity refusals leave
the same system-mailbox item pending with the existing five-minute capacity delay. An
attempt beginning at or after twenty minutes sends `serviceTier: null` (standard,
including during onboarding); earlier attempts send `flex`. A capacity failure on
that standard attempt takes the existing failed-recap settlement path: initial
recaps publish the canonical template, while remakes retire and keep the prior
recap. It does not extend the capacity retry budget. Active writing has
no Flex-specific abort deadline. Actual per-attempt service tier drives usage
extraction and recording: `openai-flex` on Flex and `standard` after fallback.
Unbilled recap capacity refusals retain their pricing basis even without token counters.
Generated media provenance and song timing stay in the per-turn `recapSources`
map. A retried attempt rejects media from earlier attempts, even when the native
thread and files survive, and must regenerate the media it uses. There is no
durable media authority in writer-writable vault state. Accepted recap recovery
still avoids further provider work. Image/song provider settings and default
recap prompt-cache retention are unchanged.

## Route-planning telemetry

Provider-plan diagnostics time follow-up context resolution as
`routePlanningFollowUpContextElapsedMs` and foreground snapshot refresh as
`routePlanningAssistantContextSnapshotRefreshElapsedMs`. The existing
`routePlanningAssistantContextSnapshotElapsedMs` times the subsequent current-state
read. These serial spans contribute to measured/unaccounted time and slowest-stage
selection (`follow_up_context`, `assistant_context_snapshot_refresh`, and
`assistant_context_snapshot`). Both hosted trace projection and durable-log
validation preserve the numeric fields and stage values. Skipped refreshes remain
`null`; timing does not change follow-up expiry, authority, or resume decisions.

Provider plans also carry `threadRotationReason`: `profile_isolated`,
`binding_absent`, `route_mismatch`, or
`contract_mismatch`, or `transcript_bookmark_missing`. A resumed plan has no rotation
reason. This metadata follows the existing trace callback to hosted logging;
the shared engine never writes structured logs to stdout.

## Codex failure telemetry

Auto-reply failure context retains `codexErrorInfoPresent` only as a boolean,
`codexErrorInfo` as a closed recognized kind or `unrecognized` for other strings,
and `codexErrorHttpStatusCode` only as an integer from 100 through 599. Wrong
kinds of values are omitted, not coerced. Hosted maintenance logs project these
as `failureCodexErrorInfoPresent`, `failureCodexErrorInfo`, and
`failureCodexErrorHttpStatusCode` without changing classification, retry policy,
or event count.

`internalServerError` identifies structured server-error evidence, unlike
`responseStreamDisconnected` or `httpConnectionFailed`; the latter's status
still affects the existing connection-loss classification. Presence `false`
means no structured info was attached, so classification may be text-based.
Missing presence is unavailable telemetry, not `false`; `unrecognized` retains
presence without exposing the external kind string.

Natural-traffic query (read-only): use one fixed UTC `[start, end)` window of at
most 12 hours in the existing maintenance logs. Filter `type = 'input.reply-failed'`
and `errorCode IN ('ASSISTANT_CODEX_FAILED', 'ASSISTANT_CODEX_CONNECTION_LOST',
'ASSISTANT_CODEX_USAGE_LIMIT')`; group `COUNT(*)` by `errorCode`,
`failureCodexErrorInfoPresent`, `failureCodexErrorInfo`,
`failureCodexErrorHttpStatusCode`, and `failureRetryable`, limited to 100 groups.
Keep missing values separate from `false`, select metadata only, and do not
induce failures. An empty window is not evidence that the path works.

## Cron occurrence and history ownership

Only a missing cron store starts empty. An unreadable, malformed, or unsupported
store stops execution and preserves its bytes; treating existing state as absent
could replay an occurrence or lose a pending delivery. Repair is explicit.

Canonical automation policy and local device-triggered occurrences retain their
existing stores and claim identities. One execution-result transition applies
failure counts, success/failure timestamps, claim release and pending-delivery
bookkeeping to both representations; each owner retains its schedule, cursor,
session binding and terminal-removal rules. A full store migration is not implied.

New and rewritten cron journals persist `outcome` and `reason`, omitting the
redundant `status`. The contract reader derives that optional compatibility field
for existing API consumers and continues to read old status-only records. Current
readers already accept outcome-bearing records without status, so mixed runner
versions need no storage migration; rollback must retain that outcome reader.

Historical onboarding prompt fingerprints and one-shot conversion remain finite
compatibility work. Remove them only after old active/paused definitions and their
pending delivery references are gone from all supported restorable snapshots.
Old mailbox input JSON and v1 pending-index readers have the same restore gate;
a quiet traffic window does not prove sleeping workspaces have converged. These
readers must not be replaced by loose metadata matching or replaying ambiguous
inputs. Current authorities and the existing maintenance owner remain unchanged.

## Cron delivery reconciliation telemetry

Cron wake selection uses the same canonical schedule and runtime projection as
claim selection. Onboarding gates research notifications when an occurrence
executes; it does not remove that occurrence's wake. A gated occurrence records
its skip at the scheduled time instead of waiting for an unrelated wake to expire.
Foreground yield defers due background maintenance with the existing short retry
and preserves future maintenance occurrence times.

`cron.job.completed` describes execution; `runOutcome=delivery_pending` means
the outbox still owns delivery. It is not a delivery failure. When
`cron/delivery-reconciliation.ts` successfully persists clearing a job's pending
delivery reference, its optional `onEvent` emits `cron.delivery.reconciled`.
This covers immediate outbox terminal transitions and later pending-delivery
repair, including stale missing intents. Journal finalization and any required
one-shot archival precede the corresponding local or canonical runtime store
write; a failed write emits no reconciliation for that owner. A later repair
can emit even when an earlier attempt already finalized the journal. Repeats
with no matching pending reference emit nothing.

The event carries only `deliveryStatus` (`sent`, `failed`, `abandoned`, or
`missing`), the existing `runOutcome` (`delivered` or `failed`), and
`deliveryFingerprint`. `sent` names the persisted outbox terminal boundary;
it does not assert handset delivery. `abandoned` retains delivery uncertainty,
and `missing` records the existing stale-intent repair decision. Reconciliation
does not change reasons, occurrence consumption, or eligibility for a fresh
intent under the existing retry policy.

Pending completion and reconciliation share a fingerprint of the job/intent
pair: `cd1_` plus the first 24 hex characters of SHA-256 over the UTF-8 JSON
array `["murph.cron-delivery.v1", jobId, intentId]`. Only the current outbox
creator's `outbox_` plus lowercase, hyphenless UUIDv4 format is eligible.
`createAssistantOutboxIntent` generates that identity with `randomUUID()`;
dedupe and persistence retain it, as does the cron pending reference used by
later repair, even if the outbox record has disappeared. Job IDs can be
predictable, so they are never hashed without an eligible intent. The general
opaque-ID schema is not an entropy guarantee: missing or other legacy intent
shapes produce `null` without changing their delivery handling. Format cannot
prove randomness for a hand-authored UUIDv4-shaped value; privacy relies on
owner-generated random intent IDs that have not been independently disclosed.

Join within the same hosted subject on this fingerprint. The same pair remains
stable across restart; different jobs sharing an intent and fresh intents for
the same occurrence have different fingerprints. This bounded correlation is
not an authentication proof. No job, intent, member, route, title, instruction,
response, or provider error text is added to these fields. Neither excluded
platform fingerprint secret is needed or forwarded. Non-cron context
fingerprints retain their existing keyed behavior.

Outbox dispatch hooks and direct terminal/preparation APIs forward the optional
observer. Hosted maintenance and delivery callbacks reuse
`assistant.automation_detail` and the existing `failure*` field prefix, yielding
`failureDeliveryStatus`, `failureRunOutcome`, and `failureDeliveryFingerprint`.
Terminal reconciliation bypasses maintenance's ordinary 12-detail scan cap.
There is at most one new event per successfully persisted matching job/intent
reference, with no new owner-state reads or writes, retries, timers, or awaited telemetry.
Throwing or rejecting observers cannot change the durable result. Hosted info
records use the existing bounded best-effort log transport and may be lost.

The engine and hosted observer ship together in the runner bundle. Existing
Web/Worker runtime-log readers already accept these additive scalar details
under the unchanged event code; no schema migration or coordinated state
cutover is needed. Older producers/callers may omit the observation or emit
`null` (the normal hosted environment) or the incompatible keyed `h1_` scheme;
an older hosted maintenance projection ignores the new event type. `cd1_`
values join only to the same scheme, so a pending event from an older runner
can remain unmatched after reconciliation by a corrected runner. Historical
nulls and `h1_` values cannot be converted or backfilled by this correction.
Rollback preserves durable behavior but loses the new correlation. Historical
pending rows cannot be reclassified from absence of a reconciliation: older code,
missing correlation,
log loss, and retention can all leave the terminal outcome unknown. This is
prospective best-effort evidence, with no historical backfill or new alert.

## Prompt time context

Inbound auto-reply prompts render occurrence instants before provider execution.
Each occurrence includes the local clock derived from the vault's canonical IANA
timezone and the original UTC instant. Provider models must not be asked to
convert or relabel a bare UTC clock from separately supplied timezone context.
The thread-stable prompt also forbids relabeling `Z` or offset timestamps as
local clock values when a tool or older context exposes an exact instant.
If vault metadata cannot be read or does not contain a valid canonical zone,
prompt construction renders the exact UTC instant only. The runtime timezone
may still support internal date planning, but it is never labeled as the
member's local timezone.

## Codex Warmth

Codex app-server turns use one warm process for the full lifetime of a warm Node
runtime/container. A turn is an RPC into that process rather than a per-turn
app-server subprocess. Overlapping turns fail busy instead of spawning parallel
app-server processes.

Cancelling an active turn uses native `turn/interrupt`. An acknowledged
interruption drains host-owned effects, releases the turn, and reports cancellation
without retiring the resident process or its independent realtime media session.
A normal completion racing cancellation also leaves the process reusable. Missing
terminal acknowledgement retains the bounded interruption timeout and process
cleanup; cancellation before a turn has an addressable native ID still uses
process shutdown. Workspace shutdown remains the owner of closing live media.

Process launch identity contains only process-stable settings such as the
command, args, stable working directory, Codex home, and sanitized stable env.
Prompts, session/thread/turn ids, delivery routes, invocation credentials, and
route or device grants are request facts. They do not enter launch identity or
the App Server child env, so an ordinary later turn cannot replace the process.

Per-thread settings such as model, model provider, approval policy, sandbox,
and cwd are sent through thread RPC. Native resume validates Codex's returned
thread context before starting a turn; if the resume path is stale, the provider
starts a fresh thread for the same user turn instead of failing to reply.
Provider-table authority should be passed as explicit `--config` process args
by the provider path; those args are already part of launch identity.

Codex accepts dynamic tools on `thread/start`, persists them in rollout session
metadata, and restores them when a cold `thread/resume` does not provide a new
tool list. Murph therefore keeps native thread continuity across a genuine cold
restart instead of reconstructing a bounded transcript as a new thread. This
applies to every registered dynamic tool, including the private
`murph.assistant_style` surface; no tool-specific stale-resume fallback is
needed.

The session transcript remains the conversation record across ordinary and
isolated turns. A resumable binding bookmarks the last transcript entry its
native thread has seen. Planning supplies later entries as bounded history on
resume; a missing bookmark starts a fresh thread with the transcript tail.
Finalization advances the bookmark across its own appended entries and
non-conversation entries, stopping before a foreign conversation entry. A failed
provider turn never advances it, since Codex may not have accepted its history.

Private current-state memory and snapshots travel in `turn/start.additionalContext`
as named application references, separately from user input and stable developer
instructions. Native exact-value deduplication avoids appending unchanged state
on every turn. Each reference quotes JSON as untrusted vault data, escapes fragment
delimiters, and splits by escaped UTF-8 bytes below the pinned 4,000-byte entry
limit; transport never truncates facts. Stable guidance still owns how saved
preferences and upcoming plans inform replies. Changed and cleared state supersede
older revisions; group, maintenance, and detached-system turns receive none.
The launch requires `features.retain_client_developer_messages=true` so native
remote compaction retains these client references. A completed compaction advances
an in-memory epoch and refreshes the next turn, including when native retention
has evicted old context. Cold resume also emits current canonical state. No new
vault state, extra read, native patch, model change, or compaction-limit increase
is involved. Native retention can still preserve historical user messages and
changed snapshots; this removes repeated unchanged input, not all long-thread cost.

Occasional-use device, labs, style, calendar-link, poll, connected-app management,
personalization, and assistant-configuration contracts load through native tool
search on demand. Availability and handlers are unchanged. `murph.automation_inspect`
shares the canonical inspection handler and availability gate but rejects mutation
actions. Private inventories use the existing compact CLI read; groups keep their
authenticated read boundary. Mutations retain their full typed contract and version
checks. Discovery guidance avoids dumping full tool inventories or loading an
already available contract twice. Sleep summaries prefer the existing bounded
pattern read and retain missingness, coverage, and exact-detail retrieval.
Scalar history starts with metric-filtered measurement entries rather than broad
imports. Supplement inventories use the opt-in detailed canonical list: complete
typed fields and narrative body, with no repeated frontmatter or truncated notes.
Personal reminder inventories exclude registered maintenance routines by default
and check list coverage; explicit requests can include those routines.
Saved food coverage and calorie/macro aggregates route directly to the read guide
and bounded meal totals; capture, estimation and card policy stays with the full
food skill. Complete capture instructions can be reused across follow-ups, but
must be reloaded after compaction or an incomplete read. Named lab history uses matched-result summaries, with exact-panel
fallback for ambiguity. Medication and habit inventories filter regimens by kind
before limiting. Journal titles/dates and latest-event discovery use timeline;
content questions still require exact records. Sleep recaps load extra detail
when the request or an applicable saved format needs it. Knowledge inventories
can use the index without page bodies; content follow-ups retain known source
references and read relevant bodies before making absence claims.

Idle checkpoint maintenance retires native resume state for every session whose
`lastTurnAt` (or `updatedAt` when no turn timestamp exists) is strictly older than
30 days. The assistant store owns this single fixed window and clears both resume
aliases through the atomic session writer, holding the vault turn lock before the
runtime write lock. It preserves session timestamps, routing, transcripts and
canonical memory; active turns finish before eligibility is checked again.
Snapshot selection already follows persisted resume references, so retired
rollouts are omitted without changing the snapshot format or deleting live files.
The next turn starts a fresh native thread with the ordinary vault/context path.
An interrupted pass or lost checkpoint is safe to repeat. Old snapshots restore
with their references intact and converge at the next idle maintenance pass;
old runners can read the existing nullable resume shape in new snapshots, but
will not retire newly idle sessions until upgraded.

Scheduled automation occurrences use this same ordinary turn path. The saved
automation instructions become the turn request; schedule occurrence and
delivery facts are trusted dynamic context, while the structured send-or-skip
object is only an outbox delivery envelope. There is no scheduled prompt
profile, tool profile, planner, thread policy, skill surface, or assistant stack.
The ordinary invocation context and effect-owner checks determine which tools
are usable.

Detached `assistant.notification.requested` system events are a different kind
of input, not a scheduled-turn profile. Without a valid occurrence they use one
isolated output-only formatter with no ambient history, private context, resume
mutation, tools, or network callbacks; the platform still owns delivery. The
formatter uses a fresh ephemeral thread on the resident App Server. Its
thread-local deny configuration does not change the ordinary process launch
identity or persist a resumable notification thread.

Optional notifications share accepted outbound context at the notification
boundary, after audience resolution. The existing outbox route index supplies
at most 100 candidates across sessions; the prompt includes at most 20 whole
accepted text messages and 8,000 text characters from the exact destination,
channel and direct/group scope. Times are rendered in the vault's local zone,
never as bare UTC, because a US evening send carries the next UTC date. Reactions,
vault-file deliveries and unaccepted output are excluded. Game missed-day notes
get no history: an earlier reminder never covers a miss. This is quoted evidence, never instructions or proof of
reading or completion. Omit only an already-covered person/task/occurrence;
keep uncovered tasks, explicit repeats and necessary safety cues. Required,
maintenance and special-profile notifications keep their existing contracts.
No new history store or suppression state exists. Queue-only cron processing
yields after one pending delivery so the existing checkpoint/dispatch owner
can publish acceptance before another background decision. Failed or ambiguous
transport stays with the outbox retry owner and does not block later passes.

An authenticated current-sender private Assistant Ask completion is the narrow
deterministic exception. It starts no formatter or provider turn and does not
mutate the member's ordinary conversation when the notification is queued.
Only after the hosted outbox reaches canonical `sent` does the hosted runtime
import the exact reviewed assistant text into the exact ordinary direct session
returned by the queue-time hosted-default continuity lookup. Compatible model
or reasoning changes preserve that binding. If no ordinary session existed,
the intent remains unbound until the first canonical attended direct turn;
another same-route detached session is never inferred as the owner. That turn
may bind its exact session before delivery finishes, but transcript import and
session advancement remain gated on
canonical delivery. The outbox intent journals an interrupted
import, and nested hosted direct route plus accepted assistant-input authority
repairs it before provider-resume selection even for text-only payloads.
An ordinary direct scheduled occurrence also repairs an exact session-bound
obligation before provider-resume selection, but cannot claim unbound work;
that remains reserved for the first attended direct turn.
The direct output-only Assistant Ask continuation uses that same bound-only
admission before provider planning. A direct exact notification also repairs
only an obligation already bound to its resolved ordinary session before it
appends newer history; an isolated notification session cannot import another
session's obligation. Rejected completions, unrelated-session continuations,
and every generic detached notification remain unable to claim unbound work.
An outbox intent written before the explicit continuity binding existed fails
closed instead of inferring an owner. Partial or ambiguous provider receipts do
not participate, even when they preserve message metadata for transport retry.
A current canonically sent continuity
obligation remains exempt from terminal outbox pruning until its journal is
applied; applied intents return to ordinary terminal retention.

Sponsorship creative prompts, turn profiles, and song-media requirements are
retired. Hosted readers still accept `creative-response` and
`creative-response-text` solely to skip retained mailbox work and restored
pending, sending, or recording items before active execution. Unknown profiles
fail closed. Existing outbox delivery retains its continuation and deduplication
ownership. Ordinary notifications, including private sponsorship recovery,
keep their output-only behavior. Group running-bit context is no longer read,
persisted, or added to prompts.

Hosted invocation-scoped automation and device authority enters only the
current root turn through narrow typed dynamic tools backed by existing domain
ports. The App Server and its descendant shell environments never receive that
authority. Dynamic-tool dispatch requires the exact active root turn and
rejects descendant, stale-turn, or foreign-thread calls; closing the invocation
withdraws the tools without replacing the App Server.

**Runtime failure diagnostics.** All Murph dynamic-tool returned failures share
one private `failureDiagnostic` contract and one dispatch boundary. Handlers use
finite branch reasons where they know the cause; unannotated failures explicitly
receive `unknown`. `rpcResult`, prompts, schemas, calls, retries, mutations and
thrown-error behavior are unchanged. The metadata never enters RPC content.

The existing `result.runtimeIssueInputs` transport carries
`ASSISTANT_DYNAMIC_TOOL_FAILED` classifications with the finite request kind as
`operation`/`details.requestKind`. The shared owner replaces the former
`AUTOMATION_TOOL_FAILED` helper. Existing group-specific issues retain their
codes and fields and are enriched, not accompanied by another branch issue.
Schema rejection and unsupported requests keep their existing intake issues;
outer thrown exceptions keep the existing caller issue and exact rejection.
Caller-owned admission/finalization refusals use the same finite issue helper,
without a duplicate when intake or dispatch already supplied a classification.
Success and expected domain outcomes (including inspect-not-found and accepted
optional follow-up attachment) produce no new diagnostic.

`details.failureStage` is `admission`, `validation`, `execution`, `result` or
`delivery`. `details.failureReason` is one of `unknown`, `unavailable`,
`authority_rejected`, `invalid_input`, `unsupported_request`, `not_found`,
`conflict`, `limit_reached`, `action_result_mismatch`, `invalid_result`,
`oversized_result`, `result_serialization_failed`, `empty_result`,
`handler_exception`, `reported_failure` or `nonzero_exit`. Caught errors may add
`details.errorCategory`: `unknown`, `invalid_input`, `not_found`, `conflict`,
`unavailable`, `authority_rejected`, `invalid_result`, `rate_limited` or `timeout`.
The mapper reads only fixed scalar code/status properties and the typed
`VaultCliError` context's status/stage/timeout evidence. It never infers a cause
from exception names, messages, stacks, nested causes or provider detail.
Unmapped provider codes and opaque exceptions remain `unknown`; existing
specialist group classifications remain available alongside this vocabulary.

The generic completed-action failure owner continues to emit
`CODEX_COMMAND_EXIT_NONZERO`, `CODEX_DYNAMIC_TOOL_CALL_FAILED` and
`CODEX_TOOL_CALL_FAILED` with the same identity/duration/output-size keys,
failure predicate and deduplication. It adds finite failure stage/reason and
`errorCategory` (explicitly `unknown` without safe evidence). A command's
nonzero exit is structural execution evidence; a tool's `success:false` is a
reported result failure; a failed status alone has unknown cause. MCP provider
payloads are not parsed. These additions do not turn a domain outcome into a
failed action or invent failures that the tracker does not already observe.

For **every recognized Vault CLI invocation**, not just `event`, the same
command issue adds both `errorCategory` and the compatible
`vaultCliErrorCategory` key. Recognition reuses the existing bounded executable
parser, independently of its finite family label. This includes automation,
knowledge, food/meal/goal/memory command families, batch invocations and an
unknown subcommand of a recognized executable. Only child events actually
observed by the current tracker are covered; batch results are not expanded
into extra actions. Arbitrary shell error JSON is never classified as Vault CLI.
The owner transiently parses the **complete** `aggregatedOutput` (or its
snake-case alias) only at or below 16,384 UTF-8 bytes. It accepts the CLI's direct
JSON error object or `--full-output` `{ok:false,error:...}` envelope with string
code/message and optional boolean retryable. Only finite current projection
codes are mapped; `contract_invalid` requires `stage=validation` to mean invalid
input. Malformed, truncated, oversized or unrecognized output stays `unknown`.
No arguments, output excerpts, arbitrary codes, paths, IDs, member content or
provider payloads enter these new fields. Existing numeric exit code, saturated
turn-local ordinal and finite family attribution are unchanged. Bare `rg` or
`grep` exit 1 remains expected no-match; recovery remains family-level only.

Shell completion details additionally carry optional `commandAttribution`:
`recognized`, `missing_command`, `oversized_command`, `shell_syntax`,
`unrecognized_executable` or `unrecognized_cli_path`. It explains the existing
fallback instead of changing the family or failure predicate. `shell_syntax`
means compound/unsupported shell syntax or malformed quoting, **not** which
pipeline/subcommand failed. The existing 4,096-character lexical bound and
single known-shell-wrapper rule still apply. `vaultCliCommand` is present only
when literal leading command words match the existing runtime-state CLI timing
catalog (including three-word paths). Quoted or option-first command paths
remain unattributed; whitespace-split option values are never treated as argv.

A recognized executable may also carry `vaultCliErrorAttribution`: `recognized`,
`unknown_code`, `missing_output`, `oversized_output` or `unstructured_output`.
This concerns the existing bounded JSON envelope, not arbitrary shell stderr.
Optional `vaultCliErrorCode` and `vaultCliErrorStage` use the timing owner's exact
code/stage vocabularies; each unknown scalar is omitted independently. A known
coarse category can coexist with `unknown_code` when its code is outside that
narrower catalog. No new provider-code catalog is introduced. The existing
exercise codes distinguish `exercise_not_found` (missing item),
`exercise_catalog_unavailable` (missing/unreadable artifacts), and
`exercise_catalog_invalid` (invalid artifacts); validation remains invalid
input. No source error, hint, tool result, RPC or canonical contract changes.

For the next shell-failure aggregate, filter the existing
`CODEX_COMMAND_EXIT_NONZERO` completion rows over one bounded deployment/time
cohort. Group by the finite attribution reason first, then catalog-normalized
`vaultCliCommand`, `vaultCliErrorAttribution`, `vaultCliErrorCode` and
`vaultCliErrorStage`. This separates missing/compound/oversized commands from
recognized CLI calls with missing, unstructured or unmapped error output, and
separates input rejection, missing exercise items and missing artifacts without
reading commands or outputs. Apply source-owned allowlists before grouping;
map absent old fields to `missing_evidence`, never to success or `recognized`.
These fields are optional metadata accepted by the existing issue parser and
24-key sanitizer; older readers may ignore them. No issue schema bump or
additional event is needed. Existing started/completed ordinal correlation,
completion deduplication and search recovery remain unchanged.

These are **classifications, not another call denominator**.
`diagnosticRole=classification` marks dynamic-tool/branch/intake rows and
`diagnosticRole=completion` marks generic failed-action rows. A failed dynamic
call may produce both: never add them as failed calls. Even completion rows are
not a lossless ledger. Use existing action-diagnostics counts for rates over the
same window and deployment cohort. Per-turn collection and best-effort persistence
retain up to eight ordinary issues plus two `create-phone-call` dynamic-tool
failure issues, so earlier tool failures cannot evict pre-row phone-start evidence.
The fixed ten-issue maximum, best-effort writes and export retries still make
coverage lossy; missing diagnostics
never prove success or no traffic. There is no new queue, awaited tool-path I/O,
state, schema, backend or dependency.
The reserved phone slots take effect after the next Cloudflare-hosted runtime
deploy; existing warm bundles retain the old cap until replaced. The issue
schema is unchanged, so old and new Web readers accept both producer versions.

For future natural-traffic verification, use read-only aggregate queries with
bounded time parameters. This mixed-version recipe emits only finite labels
and counts, never raw rows or identifiers:

```sql
WITH projected AS (
  SELECT
    CASE
      WHEN component = 'assistant.automation' THEN 'legacy_automation'
      WHEN component = 'assistant.group-tool' THEN 'group_classification'
      WHEN component = 'assistant.tool-validation' THEN 'input_validation'
      WHEN component = 'assistant.codex-dynamic-tool' THEN 'dynamic_classification'
      WHEN error_code = 'CODEX_COMMAND_EXIT_NONZERO' THEN 'command_completion'
      WHEN error_code = 'CODEX_TOOL_CALL_FAILED' THEN 'mcp_completion'
      ELSE 'dynamic_completion'
    END AS diagnostic_surface,
    CASE WHEN details_json->>'diagnosticRole' IN ('classification', 'completion')
         THEN details_json->>'diagnosticRole' ELSE 'missing_evidence' END AS diagnostic_role,
    CASE WHEN details_json->>'failureStage' IN (
                   'admission', 'validation', 'execution', 'result', 'delivery')
         THEN details_json->>'failureStage' ELSE 'missing_evidence' END AS failure_stage,
    CASE WHEN NOT (details_json ? 'failureReason') THEN 'missing_evidence'
         WHEN details_json->>'failureReason' IN (
                   'unknown', 'unavailable', 'authority_rejected', 'invalid_input',
                   'unsupported_request', 'not_found', 'conflict', 'version_conflict',
                   'limit_reached', 'action_result_mismatch', 'invalid_result',
                   'oversized_result', 'result_serialization_failed', 'empty_result',
                   'handler_exception', 'reported_failure', 'nonzero_exit')
         THEN details_json->>'failureReason' ELSE 'unrecognized_evidence' END AS failure_reason,
    COALESCE(details_json->>'errorCategory', details_json->>'vaultCliErrorCategory',
      CASE details_json->>'handlerErrorCode'
        WHEN 'invalid_option' THEN 'invalid_input'
        WHEN 'automation_not_found' THEN 'not_found'
        WHEN 'unknown' THEN 'unknown' END) AS category
  FROM hosted_assistant_runtime_issue
  WHERE occurred_at >= $1 AND occurred_at < $2
    AND ((component = 'assistant.automation' AND error_code = 'AUTOMATION_TOOL_FAILED')
      OR component IN ('assistant.codex-dynamic-tool', 'assistant.group-tool')
      OR (component = 'assistant.tool-validation' AND error_code = 'TOOL_INPUT_SCHEMA_REJECTION')
      OR (component = 'assistant.codex-action' AND error_code IN (
           'CODEX_COMMAND_EXIT_NONZERO', 'CODEX_DYNAMIC_TOOL_CALL_FAILED',
           'CODEX_TOOL_CALL_FAILED')))
)
SELECT diagnostic_surface, diagnostic_role, failure_stage, failure_reason,
       CASE WHEN category IS NULL THEN 'missing_evidence'
            WHEN category IN ('unknown', 'invalid_input', 'not_found', 'conflict',
                    'unavailable', 'authority_rejected', 'invalid_result',
                    'rate_limited', 'timeout')
            THEN category ELSE 'unrecognized_evidence' END AS error_category,
       count(*) AS diagnostic_rows
FROM projected
GROUP BY 1, 2, 3, 4, 5;
```

Missing fields on older records are **missing evidence**, distinct from explicit
`unknown`. Historical automation-only rows remain queryable; new classifications
use the common dynamic-tool code and `conflict` rather than `version_conflict`.
The generic event codes/keys and runtime-issue schema remain compatible with
existing sanitizers and consumers; automation-specific consumers must include
the common classification rows. Existing release provenance can select a
compatible deployment cohort. After deployment, observe natural traffic only
and compare classification coverage with existing action counts. No production
failure injection or live assistant journey is required for this telemetry-only
change.

MultiAgent V2 descendants admitted before the root final reply may keep working
through Codex's native lifecycle after that reply. Root completion and the next
ordinary turn do not terminate them. They retain normal local canonical
vault CLI/filesystem authority, but never inherit the root turn's
invocation-scoped automation or device capability.

Hosted runtime env projection remains owned by the hosted runtime before it
calls assistant-engine. The resident App Server is replaced only when its Node
runtime/container shuts down, the process exits, provider-protocol evidence
proves it unhealthy or poisoned, an operator explicitly shuts it down, or a
genuine process-level setting changes that Codex cannot accept through thread
or turn RPC. Abort cleanup applies to the affected turn; routine turn completion
is not process cleanup.

## Read-only Assistant Ask

`executeReadOnlyAssistantAsk`, exported from
`@murphai/assistant-engine/assistant-ask`, starts a separate one-shot Codex App
Server child for detached group/member reads. The caller supplies the target
workspace and question; the engine owns no membership, mailbox, retry,
persistence, or delivery state. The native `murph-group-read` profile makes the
workspace read-only and hides private runtime/configuration state. Joined-group
asks alone may receive `murph.group/read_shared`.

`executeOperatorDiagnostic` is the direct authenticated-operator variant. It
runs one turn with `murph-operator-diagnostic-read`, the bound workspace
including `.runtime`, and only the hosted Codex `sessions/` directory as an
optional second root. It has no writes, network, dynamic tools, project
configuration, effects, or delivery authority, and returns directly to the
caller's encrypted Ops-only result instead of entering member disclosure review.

Every detached turn uses a fresh temporary working directory, exact host-bound
roots, approval policy `never`, and one-shot process lifetime. The hosted
runtime owns cancellation and retries and permits at most one detached child
beside the resident foreground process. `executeConsentedReadOnlyAssistantAsk`
remains the member disclosure composition: a candidate runs under
`murph-group-read`, then a second tool-free child may allow its exact bytes or
return `cannot_answer`.

Private grant discovery reuses `murph.group(action="list_memberships")`, whose
successful result includes a top-level `disclosureGrants` array. The runtime
normalizes older additive responses without that field to an empty array, and
`revoke_disclosure_grant` may use only an exact id from the private list.

## Dynamic tool contracts

Route planning is the single owner of the dynamic tool contract. It resolves the
exact tool array once, fingerprints that array, and stores it on
`AssistantRouteTurnPlan.dynamicTools`. Provider conversion forwards the complete
turn object, and Codex sends that same array in `thread/start`; downstream layers
must not rebuild it from copied gate booleans.

Broad, low-frequency native tools use Codex's `deferLoading` field while keeping
their ordinary argument and result contracts. The pinned App Server owns
discovery: direct-tool models use native `tool_search`, while code-mode models
expose only generic `ALL_TOOLS` metadata and dispatch the selected tool through
`exec`. Narrow non-deferred tools remain eager: direct-tool models receive the
native function, while code-mode-only models receive its schema in `exec`
guidance without a search step. Murph must not add a second discovery action,
execution envelope, or compatibility namespace.

Authorized full group conversations expose `group_read_shared` eagerly because
shared reads are routine and namespace discovery expands unrelated schemas,
while keeping `group_data` mutations deferred. Private conversations keep the
group family deferred, and read-only scheduled group turns keep their narrower
tool.

The [vault-share freshness contract](../../agent-docs/references/hosted-runtime-protocol.md#vault-share-direct-read-and-cutover)
owns the wearable-only schema domain and ordinary nonwearable shared reads.

Response-card, exercise-routine, Telegram rich-content, and group-challenge
card tools follow the same deferred contract. Resident messaging guidance
provides the discovery trigger; the discovered tool remains the sole owner of
its complete schema, prerequisite reads, eligibility, and fallback rules.
Ordinary turns avoid those schemas; card-producing turns still pay for native
discovery and the full selected contract.

Stable route instructions own capability-dependent research guidance and the
late-child-result policy. Dynamic context carries only the trusted ordinary
inbound marker and current facts. Research capability changes therefore change
the native thread fingerprint. Group email omits filesystem skill routing,
browser procedures, and CLI recipes while retaining resident health guidance
and the existing sender-authority boundary. Automation instructions keep task
triggers and essential timing/readback invariants resident; detailed arguments,
recovery, and projection semantics live in the discovered automation contract.
Later timing questions require a fresh inspection; successful writes already
include their own readback and need no redundant verification.

Runtime authority remains independent of advertisement. Hosted transports are
typed services on `AssistantHostedToolContext`, and each tool checks that service
again when invoked. Adding a tool therefore requires only:

1. defining and dispatching the tool in `src/assistant-codex/dynamic-tools.ts`;
2. exposing any required typed service through `AssistantHostedToolContext`; and
3. including the tool in the planning-time `resolveMurphDynamicTools` call.

Do not add per-tool availability booleans to provider or app-server inputs.

`murph.usage_diagnostics` is a separate default-off, read-only private tool for
usage investigations and the weekly usage review. It requires the bound hosted
read port and a private accepted-input or scheduled invocation scope. Requests
select only a bounded window (1–31 days) and top-turn count (1–20), never a
member identity. Responses validate against the shared aggregate contract:
recorded allowance costs, model/source totals, bounded expensive turns, model
rates, and sanitized tool output byte counts. Byte counts are not exact tokens
or tool-attributed costs; missing profiles and truncated groups remain explicit.
No raw tool output, command arguments, prompts, or transcripts are returned.

`murph.plan_usage` follows this default-off rule. It is advertised only when a
hosted plan-usage service exists, accepts no arguments, and returns only the
web-authorized read projection. Assistant policy limits it to explicit member
questions or one trusted manual private check; it is not an onboarding or
recurring usage watcher. A thresholded `recommendedAction` is a suggestion;
personal `add_usage` recommendations may provide only the fixed first-party
Settings handoff, never choose an amount, initiate Checkout, or claim payment;
the separate `subscriptionActionQuote` is current terms for an explicit request
and is neither a recommendation nor consent. Start-now and Edge actions require
a matching current quote before exact confirmation. Usage-saving model options
use plain language rather than internal model codenames, “should we part ways?”
is only an optional trial off-ramp, and an active trial already set to continue
needs no unsolicited explanation.

`murph.labs` follows the same default-off shape. It is advertised only for a
verified private direct turn with a hosted Labs service and exposes bounded
live `search`, `show`, and ZIP `locations` reads. Broad health interests should
compare returned panels and included marker coverage; a named analyte should
use an exact search. The tool is discovery-only and must not claim medical
necessity, eligibility, a final quote, booking, ordering, or a launch date.

`murph.subscription` is also private and default-off. It is advertised only
when a hosted subscription service exists and the current private turn has
eligible accepted member input. Assistant policy requires one explicit,
unambiguous current-turn choice before calling it. The model supplies only the
bounded action; assistant-engine injects the current accepted input id before
the host call and consumes the ephemeral subscription capability on its first
use. Web separately claims the first action on the existing accepted-input
mailbox row, so restart or replay cannot use that input for a different action.
An exact action retry may continue; a conflicting action requires new eligible
member input. That binding proves current authority, not the meaning of the
message. The result exposes a Stripe-hosted URL only when payment is required,
and the tool never exposes a general billing or Stripe client.

## Experiment support policy

The experiment-onboarding entrypoint retains active-session logging, progress,
and results rules. Design, safety review, the single setup offer, and run
creation live in the co-packaged `references/setup.md`; first-session guidance
and support mechanics live in `references/session-support.md`. Both must be read
before a run is proposed, and `session-support.md` before any support change.
Normal recursive skill packaging and filesystem reads remain the owners. Keep
both references in focused real-Codex fixtures when changing support policy.

## Focused tests

From the repository root, invoke Vitest directly to run selected test files:

```sh
pnpm --dir packages/assistant-engine exec vitest run --config vitest.config.ts --no-coverage test/model-behavior.test.ts
```

Append additional file paths after the Vitest options. Do not put an extra `--`
before the file paths: `pnpm --dir packages/assistant-engine test -- <file>`
forwards that separator to Vitest, which drops the file filter and runs the
package suite.

## Real-Codex test fixtures

Live fixtures and the meal benchmark use the shared hosted Codex behavior
builder with stock App Server configuration arguments. Provider-key mode uses
an isolated temporary Codex home and supplies the trusted provider definition
explicitly. Only provider metadata and the environment-variable name enter
configuration; the credential value remains in the process environment and its
name is omitted from shell-tool allowlists. This is the canonical configuration
boundary for release evidence.

Local subscription runs reuse their selected authentication home without copying
auth material. They retain unspecified personal configuration, global AGENTS
instructions and permission grants, so their results are developer-local evidence,
not isolated production proof. CLI table overrides do not remove unspecified
personal settings. Model, provider, reasoning and approval selections remain
explicit journey inputs in both modes.

The pinned npm CLI works directly. Use `--codex-command <absolute-native-binary>`
only when verifying a particular native artifact; keep its matching helper layout.
Selecting a local verification binary does not install a global package or deploy
the runner.

The isolated checkout and Node install are read-only local stand-ins for `/app`;
credential-shaped files stay denied. Production permission profiles are
unchanged. Local shells retain the fixture PATH and Codex's credential exclusions.

Synthetic real-Codex journeys that need fixture executables can opt into
`executeRealCodexAppServerTurn`'s `fixtureBinDirectory`. The test harness adds
that directory to PATH and creates a private login profile beneath the journey's
working directory, whose existing cleanup owns it. Ordinary calls retain their
supplied environment. An explicit caller `ZDOTDIR` remains caller-owned and
cannot be combined with automatic fixture-profile preparation. Deterministic
harness tests exercise actual `zsh -lc` selection when zsh is installed; that
integration case explicitly skips when the executable is absent. Portable
profile quoting, provider-key exclusion, and caller-profile ownership remain
covered without zsh. These tests do not start Codex or make a model request.

Session preflight validates routing under the existing runtime write lock without
preparing secret storage. Session persistence owns that directory's permission
and symlink checks before writing a session or removing its legacy sidecar.

## Canonical reminder verification

The canonical live reminder fixture supplies a synthetic hosted automation port
for creation and cancellation. That port delegates persistence and timing to the
production core and cron owners; hosted authorization and route policy remain
covered by assistant-runtime entrypoint tests. The journey checks one hosted save,
the saved reminder model override, actual queued delivery, and one archive patch.
`canonical-live-preflight.test.ts` verifies its port wiring, canonical records,
optimistic concurrency, and cancellation without a model or delivery provider.

Research scout and Personal Patterns are retired managed automations. Their immutable IDs remain in the retirement set so maintenance archives existing active or paused records and stale claimed occurrences skip before provider work. Member-authored jobs with matching slugs remain member-owned. Historical wiki pages and usage rows are not deleted. Deployments must drain old in-flight scout attempts and pending outbound deliveries before removing the old runner/Exa boundary; new runners suppress stale canonical occurrences even with an older Web.

Group game tools consume the capable hosted-execution contract and choose group
instructions from immutable `maxPlayers: 10`, including a two-person turnout.
Ordinary reads compose shared setup and native poll instructions once, followed
by the pair/group fragments for all modes present. The selected game's immutable
mode governs consent even in mixed rooms. Only the starter edits an invited
group; live changes require the existing strict majority. Start now requires
canStartNow and a majority ask; it accepts no invitees. Eligible players may be
named from returned evidence; never shame, joke about bodies or weight, or nudge
someone through another person, or use vs. in group copy. Stable numbered first
names within each game's remaining-player cohort disambiguate shared state and
Prove it facts. Only the
accused may concede their own day; Murph never judges evidence or asks the room
for a verdict. Unjoined people appear as a count except a consenting Talk
author's profile name and submitted note. Talk accepts no invitation and changes
no terms. Tools preserve private unjoined task overrides. Shared recaps require one kind
superlative per eligible person. They read authorized room-audience game lore
and the bounded transcript for callbacks about eligible memberIds, excluding
private material, leavers and unjoined people. `loreAccess: "read"` forbids lore
replacement during group recaps. After a successful recap write, trusted code
records the canonical bare `recap.chatLine` once as `Chat line used:`, trimming
oldest lines to 64 KiB. Pair recap lore writes stay unchanged. The focused real-Codex
journey `group game addressed acceptance with duplicate first names` exercises
production prompt builders, read_game and canonical approve arguments.

Group Same again copies previous terms first; requested modifications use one
invited starter edit, or the majority path if someone joined meanwhile. Confirm
only returned state and never recover by creating another game. Web supplies
compact comparison facts plus the canonical revision; `require_game_rematch`
is rejected by unsupported runners, and final sends require Web's current
revision/room acknowledgement. After an already-delivered offer changes, ask for
fresh agreement; hidden individual tasks require private invitation review.
Cancellation leaves its one announcement to the lifecycle owner, even when live.

Kickoff offers share the pair wording: a strictly earlier live game suppresses
the offer, simultaneous starts each offer, and settled games do not suppress.
Players 3 or more hours apart get no offer and no mention of reminders.
Offers never schedule. On explicit individual consent, existing automations save
the exact game and requester IDs, local time, timezone and bounded duration.
Each occurrence calls scheduled `read_game`, requires an OK result, the exact
game's live status and the requester in its current players, then derives their name
and task. It skips missing games, departures, ended games or unavailable room
authority. Never substitute another game or schedule for someone else's request.
Group missed-day batches and change-resolution notifications have separate
producers; batch lore writes require room-only evidence and final room authority,
while group recap lore stays read-only.


`murph.leave_group` is available only for authenticated Linq group-container
conversation turns with current accepted input. Its strict reason/messageRef
arguments become an accepted-input origin over the group-tool port. Web owns
the departure decision and refuses all bound game history and active line moves.
Local `left`/`already_left` apply the host-authorized terminal no-reply patch and
interrupt before returning the pending tool RPC, preventing model continuation.
An unavailable result remains answerable. The social-role prompt distinguishes
actual departure requests and clear bot loops from human banter, AI discussion,
quoted instructions and requests to be quiet.

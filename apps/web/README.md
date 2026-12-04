# @murphai/hosted-web

Hosted integration control plane for Vercel deployments.

## Frontend evidence

The public design reference is available at `/design` with Brand, Components,
and Consent tabs. Composed-section studies live under `/screenshots/<category>`.
Reuse the component catalog before creating a near-duplicate. The canonical
catalog and PR-proof contract lives in `agent-docs/FRONTEND.md`.

Unlinked, noindex presentation studies live under `/screenshots`. Add a study
only for a difficult or reusable state. It must render the real production
component with synthetic props, no live data, no live requests, and inert
controls. A study proves presentation only. Use the real product path to prove
behavior and value. The unlinked and noindex route is not a security boundary;
never place private member data or credentials there.

Match evidence to the changed visual, state, interaction, and responsive risk.
A change can need no screenshots, one screenshot, or many. Inspect phone and
desktop when responsive behavior can change. The `Pull request evidence`
workflow requires a dedicated design proof with a supported absolute anchored
link plus Evidence and Coverage. The preliminary frontend review verifies that
the destination is repository-owned, reachable, current, and representative.
Add or update the representation only when no existing route and anchor render
the changed state. The workflow does not impose a screenshot count.

Render an OG metadata-image route directly for visual inspection with:

```bash
pnpm --dir apps/web og-assets:render -- apps/web/app/opengraph-image.tsx /tmp/murph-og.png
```

Pass a JSON object as the optional third argument for a dynamic route's params.
The command accepts only `opengraph-image.tsx` modules under `apps/web/app` and
requires the result to be a 1200x630 PNG.

`apps/web` is the canonical hosted control plane. Hosted product meaning lives
in Postgres here, not in Cloudflare worker control storage. In particular,
`apps/web` owns hosted member identity, routing, billing, email authorization,
device-sync control-plane authority, the hosted AI usage and usage-credit ledgers,
hosted computer-use browser run/checkpoint state, and the hosted mailbox,
latest workspace checkpoint pointer, and redacted runtime logs/status
projection.

Exact hosted message/event producers append encrypted mailbox items in Postgres,
then signal the pointer-only hosted Temporal workflow for the affected member.
Device-sync webhook freshness is a dirty-state path instead: web records
trace/audit facts, widens per-connection dirty resources, completes the trace in
that transaction, and appends one deterministic `device-sync.wake` mailbox
handoff only when the connection moves clean-to-dirty. Routine Junction daily
totals defer that handoff up to sixty minutes and the scheduled recovery sweep
releases it. Already-dirty level hints coalesce without another mailbox row. The dirty row remains the source of truth;
the mailbox row is only the durable handoff into the normal Temporal wake path.
Post-commit Temporal signal failures are logged as best-effort mailbox handoff
failures; repeated dirty hints while a connection is already dirty do not retry
the signal, and any stronger repair must be mailbox-wide rather than a
device-sync recovery path.
Hosted execution no longer flows through a web-owned acquire/commit/finalize run
protocol; the restored local runtime imports mailbox items, pulls dirty
device-sync state, and checkpoints its own workspace state.
Status checkpoints retaining the same normalized snapshot skip cleanup bookkeeping
entirely. New publication owns resource registration; unchanged status
updates introduce no new resource. Retirement validation and workspace CAS still
run. Changed references record current and replaced resources, preserving recovery
deadlines and metadata.

Accessible auth completion routes to `/home`, which reads the member-owned
onboarding completion state on every load. Pending members with a resolved text
contact see the contact-card picker first and then the production four-step Murph
personality picker; members without one start at the personality picker. A
successful save opens the final Welcome to Murph dialog with the resolved
messaging action. Skipping or dismissing completes the durable onboarding state,
and completed members are suppressed on later Web and companion-app loads.
Optional contact resolution fails soft to the personality picker. A one-shot
device or connected-app completion result takes foreground priority; closing it
refreshes plain Home so pending onboarding appears next instead of mounting a
second dialog.

Generic dashboard contact resolution reads only complete opaque member-channel
markers and Murph-owned destinations. It never unwraps a member encryption root
or reads the Stripe checkout email: the assigned text destination resolves from
the locally encrypted `HostedLinqLine` row, and the email option uses the signed
reply alias without exposing the member's verified address. Provider-specific
webmail shortcuts remain a Settings concern, where that verified address is
already loaded for the account-email surface.

`apps/cloudflare` remains the execution-only runtime boundary. It accepts
authenticated execution intents, restores encrypted runtime state, runs a
workspace-runtime pass, and checkpoints through the web-owned workspace CAS. It may hold
opaque encrypted runtime blobs and explicit execution-time callback data, but it is not the
canonical owner of hosted product facts.

## Browser and SMS failure diagnostics

The existing `assistant.computer_tool_failed` runtime-log event retains
`computerOperationElapsedMs` for the whole failed operation. Evaluation failures
also retain `kernelExecutionTimeoutMs` (the rounded budget sent to Kernel) and
`kernelExecutionElapsedMs` (the provider-call duration). SDK failures can retain
a numeric `providerHttpStatus` from 400 through 599. Failure categories are
closed values: `strict_mode_violation`, `timeout`, `browser_closed`,
`navigation_network_error`, `javascript_error`, or `unclassified`.
These hints do not prove whether a browser action took effect and never change
retry or unknown-outcome handling. The event omits provider prose, scripts,
URLs, and page contents; its existing private subject binding is unchanged.

Twilio Verify send failures with HTTP 400 and numeric code 21614 return the
existing invalid-request response with guidance to use an SMS-capable mobile
number. This classification does not apply to verification checks, string codes,
or other HTTP statuses. Code 60200 retains its exact allowlisted `To` parameter
requirement.

Twilio failures use the existing private route-error cause. Alongside operation,
HTTP status, numeric provider code, and exact allowlisted parameter labels, it
records whether the bounded response was parsed, missing, oversized, invalid
JSON, an invalid shape, or unreadable. For code 60200, parameter recognition is
explicitly recognized, unrecognized, or missing. Unknown labels and values are
never retained. These additive diagnostics describe new failures only; they
cannot reconstruct previously discarded historical details. Verify using
natural traffic after the managed production deployment reaches its domains.

## Connected-app transport diagnostics

Composio failures without a provider HTTP status append a fixed
`Transport diagnostic: <category>.` observation to the existing private route-error cause
message. The six categories are `sdk_timeout`, `abort`, `dns`, `connect`, `socket`,
and `unknown`; cause traversal is bounded to eight nodes and handles cycles.
Only SDK classes and exact allowlisted names/codes select categories. Raw cause
names, codes, prose, stacks, URLs, arguments and payloads are never added.

`sdk_timeout` means the installed SDK classified the failure as a timeout; its
own upstream normalization can use error text, so this does not prove that the
configured request deadline elapsed. Categories cannot prove whether a write
took effect. Public errors, retryability, ambiguous-write handling, cause chains,
provider calls and existing event counts remain unchanged.

After the managed Web deployment reaches production, inspect natural
`Hosted onboarding route failed.` records whose existing `errorDetails.type`
is `composio_transport_error`, grouping only the fixed category from
`errorCauseMessage`. Keep failures without a category as pre-deployment or
missing evidence. No new event is emitted on success, and historical causes
cannot be reconstructed from this observation.

Connected-app result-size failures add bounded attribution to existing route
failure logs only. `errorDetails.operationName` is `calendar_write_attempt`,
`email_write_attempt`, or `non_write`; the last label covers all other paths,
including account management and failures before execution, not just reads.
`errorDetails.type` is `composio_response_too_large` for the provider wire limit
or `connected_apps_compacted_result_too_large` for the compacted result limit.
Wire-limit write attribution requires the existing fixed-write execution error
wrapper; compacted-result attribution classifies a fixed write only after the
service returns. Fixed-write account-verification failures retain their separate
preflight error and details. Size attribution is omitted from response JSON;
error code, message, status, retryability, cause, success outputs, byte limits,
and compaction are unchanged. These labels do not prove completion or identify
historical writes. No arbitrary tool slugs, arguments, provider payloads, or
identities are retained in these fields.

## Reconciliation-facts failure observability

The success record's diagnostic `status` is `blocked` when access is blocked,
`work_pending` when mailbox lag or any projected workspace wake is due, and
`idle` otherwise. Wake comparisons use the same request clock as reconciliation.
This metadata-only summary does not drive scheduling or usage admission.

The Web-owned reconciliation-facts route emits one additional failure-only
Vercel record with the fixed message
`Hosted runtime reconciliation facts failed.` and schema
`murph.hosted-runtime.reconciliation-facts.failure.v1`. Its `stage` is one of
`canonical_access_workspace`, `canonical_consent`, `canonical_mailbox`,
`canonical_projection`, `canonical_usage`, `visible_access`,
`blocked_access_notice`, or `canonical_recheck`; its `errorClass` is one of
`hosted_onboarding`, `type_error`, `error`, or `non_error`. Its structured
metadata contains only `schema`, `stage`, and `errorClass`. It never includes
raw errors, messages,
stacks, causes, identifiers, route or request data, payloads, provider or query
text, or arbitrary metadata. No record is emitted on success.

Verification uses natural traffic only. From the Web deployment-ready timestamp
through the next natural occurrence, filter Vercel logs by the exact message and
schema, then count grouped only by message, `stage`, and `errorClass`. The record
is additive and Web-only: older deployments and readers tolerate its absence,
and recovery uses a fresh revert or forward-fix commit on `main` so the replacement
deployment receives current production admission.

## Checkpoint failure observability

After callback authentication succeeds, the Web checkpoint route emits at most
one additional failure record: `Hosted workspace checkpoint failed.` with
schema `murph.hosted-workspace.checkpoint.failure.v1`. Metadata contains only
`schema`, `stage`, and `errorClass`. The five stages are `request_body`,
`request_schema`, `runtime_authority`, `publication`, and `response`.
`publication` includes the missing-workspace invariant; `response` starts after
existing post-commit wake scheduling and covers parsing and JSON construction.
Error classes are `type_error`, `range_error`, `error`, and `non_error`.

The record contains no identifiers, versions, request values, paths, raw errors,
messages, stacks, causes, or arbitrary metadata. Success, CAS conflict, and
pre-authentication rejection add no observation. Diagnostic failure is isolated;
the original error continues to the existing response mapper. Later asynchronous
wake-signal failures retain their existing separate observation.

Query natural production Vercel traffic by the exact message and schema, from
the Web deployment-ready timestamp onward, and aggregate only by stage and
error class. Existing Vercel request correlation joins the record to the callback;
a later checkpoint alone does not establish acceptance of the earlier source
state. No synthetic production failure is needed. Old and new Web/Worker/runtime
combinations preserve identical request and response contracts; only new Web
emits this optional log. A fresh revert or forward-fix must pass current Web
production admission; restoring an old deployment is not the recovery path.

## Health-data withdrawal rollback floor

Deploy the consent-aware Cloudflare Worker before the Web deployment that can
record explicit `launch.health-data = revoked` events, then promote Web
immediately. The short Worker-first window is intentionally fail closed for
runtime admission if old Web does not expose the signed consent callback. Old
Web cannot create the new withdrawal event through the product flow.

Once the consent-aware Web deployment can record a revocation, both that Web
artifact and the compatible Worker are hard rollback floors. An older Web build
does not enforce the persisted revoke at Web-only provider webhooks, scheduled
sync, messaging, or cross-member shared-data reads; retaining the signed
callback route protects only Worker runtime admission and cannot make that
legacy Web consumer safe. Do not independently roll either plane below the
floor after cutover. Recover with a coordinated forward fix on the compatible
pair. A separately proposed rollback artifact would need complete proof for
every Web- and Worker-owned authority reader, not a callback-only compatibility
shim.

The supported post-cutover matrix is therefore the consent-aware Web with the
consent-aware Worker. Focused proof covers a revoked Worker runtime admission,
a revoked Web webhook/sync admission, and a revoked grantor shared-data read.
Missing legacy grants remain compatible within those current artifacts; they
are not a reason to restore pre-consent readers.

## Browser-vault dashboard loading

Signed-out visits to the shared `(dashboard)` route group automatically open
the existing auth dialog once per pathname. Dismissing it keeps the page usable;
visiting another dashboard page prompts again. Successful sign-in resumes the
current path, query, and anchor when the member's stage allows dashboard access.
Signed-in and authentication-unavailable states do not trigger the prompt.
The root auth provider derives this scope from Next's selected layout segment,
so dashboard pages do not maintain separate route lists or dialog owners.

Browser-vault dashboard sessions and public-homepage preparation read only the
published replica ref and workspace version. Refresh orchestration is imported
only when the existing after-response refresh path needs it. The browser loader
constructs one query client for the route's requested capability; the combined
metrics/labs client reuses its metrics client's core access. Session
reauthorization, exact replica identity,
route-scoped shard retention, and encrypted transport remain unchanged.

## Browser-vault member-proof rollback floor

Successful browser-vault session responses in the `empty` and `not_modified`
states carry the authenticated member's non-empty `memberId`. Ready responses
bind that identity through the encrypted replica AAD's `userId` instead of a
redundant top-level field. The browser client fails closed when either
non-ready success response omits its member proof; only the local synthetic
401/403 empty result intentionally uses `memberId: null`.

PR #586 is the permanent hosted-web rollback floor for this contract. The
production alias and retained ready deployments were proved to descend that
producer before the omitted-field reader was removed. Do not roll the Web
alias below #586: a browser loaded from a current deployment can outlive an
alias change and reject an older producer's unproved response. For an incident,
deploy a forward fix or roll forward to #586 or newer.

## Approval-outcome deployment compatibility

Approval decisions unconditionally append the generation-scoped reconciliation
wake. Keep Web at the first bundle that serves the internal action-approval read
route or newer, and keep the runtime at the first bundle that parses
`runtime.pending-effects-reconcile-requested` or newer. A rollback below either
permanent floor requires a separate migration or a forward fix that removes the
dependency; there is no environment toggle that makes a below-floor rollback
safe. See `agent-docs/references/hosted-runtime-protocol.md` and
`apps/cloudflare/DEPLOY.md` for the durable-row and committed-snapshot proof
required before any such migration.

## Direct-login deferred-checkpoint deployment compatibility

A completed direct-login handoff now means "the user completed takeover; the
profile checkpoint is pending until an authorized resume," rather than "the
profile checkpoint already finished." That persisted semantic change is
necessary for Done to return before Kernel stop/save/replacement work. A prior
web bundle will instead reuse the old task browser, mark the run running, and
consume `pendingHandoffId` without performing the deferred checkpoint.

The first production web deployment containing the deferred-checkpoint claim is
therefore the rollback floor while any matching active row can exist. Record the
production alias at that head and confirm prior web functions have drained before
treating the rollout as established. Do not roll below the floor until a database
check proves there is no active `awaiting_user` run whose pending direct-login
handoff has non-null `completedAt` and status `completed` or `checkpointing`.
After deferred writes stop, waiting one full one-hour active-run TTL before that
zero-row check provides the bounded drain condition. This is a web-only rollout;
it does not require a coordinated Cloudflare deployment.

When a valid `idle_shutdown` checkpoint matches the locked workspace version,
web commits it even if a newer durable conversation row is pending. The same CAS
commits the request snapshot, redacted watermarks, and wake projection as one
prefix, and Web returns the optional transient
`conversationInputAhead` observation so a live default-mode runtime can import
immediately; during retention-only work or shutdown, the durable mailbox row
remains the recovery source. Current
web does not return `foreground_pending`; that response remains runner/parser
compatibility for old web deployments only.
Hosted device-sync provider registration is intentionally shared with
`@murphai/device-syncd/config`; `apps/web` should reuse that assembly path
instead of maintaining an app-local provider list or provider-config object.
Routes and pages that only need connect-target metadata should use the narrower
`@murphai/device-syncd/connect-config` entrypoint so builds do not pull provider
runtime factories into static analysis.

The `/connect` catalog may also expose an explicitly guided relay without
pretending it is a hosted provider account. Zepp/Amazfit uses that path: its
card explains how to share supported data into Apple Health and then connect
Apple Health in the native Murph app. It must not create a Zepp provider row,
claim direct Zepp cloud access, or promise historical backfill. The
conversation handoff reuses Murph's existing contact routing and runtime voice
memo tool.

## Device-sync wake epoch rollout

Connection-scoped `device-sync.wake` items carry the connection row's
`connectedAt` epoch. The runtime consumes a missing or mismatched epoch as
superseded after snapshot hydration and before running the hint or jobs. It also
echoes the hydrated epoch as `observedConnectedAt` on control-plane applies, so
Web rejects connection, credential, local-state, and source writes after OAuth
replacement changes the epoch.

The epoch also fences the durable work behind a wake. Webhook acceptance
rechecks the active provider and `connectedAt` under the existing connection
mutation lock before writing dirty state; a stale claim completes as a
superseded no-op. Replacing the connection epoch under that same lock marks
compact credential-scoped dirty work processed under its row lock and deletes
its encrypted payload rows. A simultaneous runtime acknowledgement therefore
finishes first or observes the supersession on retry instead of aborting
reconnect. Already-accepted companion-HRV payloads remain pending because their
canonical import is authorization-independent.

For the first production rollout, deploy Cloudflare and the runner with
`container_rollout=immediate`, prove the exact new runner fingerprint, and then
deploy Web. The short runner-first window fails closed for legacy
connection-scoped hints while still hydrating the current snapshot; later
scheduled, manual, or provider wakes emitted by the new Web producer carry the
epoch and resume normal work. Never deploy Web first because an old runner does
not enforce the new authority field.

Once Web has emitted an epoch-bearing wake, do not independently roll the runner
below the epoch-aware bundle while that wake or in-flight work may remain.
Prefer a forward fix. A temporary Web-only rollback with the new runner retained
is safety preserving but degrades legacy connection-scoped work and may fail
old-Web apply parsing, so restore the compatible Web release promptly.

## Wearable no-data outreach preference rollout

Apply the additive preference-table migration, deploy the preference-aware Web,
and only then deploy the Worker/runtime operation that can write a member's
Garmin no-data outreach preference. Before that operation is exposed, an older
Web remains a valid rollback target because no preference row can exist.

Once the operation can produce its first durable row, the preference-aware Web
is the hard rollback floor. Disable or roll back the Worker/runtime caller first,
but keep Web at that floor or move it forward to another compatible build. A
preference-unaware Web is not a valid rollback target while preference rows may
exist: it would ignore stored off or longer-wait authority, and account deletion
could leave the foreign-key-free preference row orphaned. Recovery is a forward
deploy of a compatible Web; the additive table and rows may remain in place.

Hosted E2E orchestration helpers live under `apps/web/test/support`, not
`apps/web/src`. Application source should expose production runtime seams such
as client factories and dependency-bearing functions; the testkit owns smoke-env
adaptation, seed composition, and cross-app E2E imports.

## Saved biomarker reference context

Saved lab-result pages keep the imported source flag and per-result laboratory
range authoritative. A normalized latest source range may appear on the chart
as two dashed boundary rules or an exact one-sided limit. If the latest
comparable result has no usable numeric source range, the server may provide an exact-unit,
sourced Health Commons range labeled `Published adult comparator`; its legend
states that it is not the reporting lab's range. The browser requires an exact
unit and eligible coarse specimen kind, and it does not infer ranges, convert
units, or use a comparator to relabel the result. The initial catalog contains
named Mayo Clinic Laboratories adult serum intervals for chloride, LDH,
phosphate, and total protein. Missing, mismatched, and context-dependent
specimens omit the comparator.

The `/settings` Data & privacy export uses that same in-browser browser-vault replica path. It downloads the decrypted `murph.browser-vault-replica` JSON that dashboard pages can already read, rather than making the primary user export the older hosted account metadata bundle.

## Core responsibilities

- Garmin connect plus Oura, Strava, and WHOOP OAuth start/callback flows
- Oura, Strava, and WHOOP webhook intake
- native iOS/Android companion sign-in plus backend-confirmed, source-scoped
  Apple Health and Health Connect status
- hosted Linq and Telegram webhook ingress plus sparse routing state
- per-user device connection ownership mapping plus token audit history
- hosted member core, identity, routing, billing, email-authorization, and legal-consent slices
- signed hosted user crypto root envelopes plus append-only crypto audit rows
- encrypted hosted mailbox rows and lane counters for durable execution inputs
- latest hosted workspace checkpoint metadata plus redacted runtime logs/status
- immutable hosted AI usage rows plus append-only purchased usage-credit entries
  and their bounded member balance projection in Postgres
- event-id keyed Linq first-contact classifier decisions with no classifier
  prompt/response bodies; the legacy rejected-message-text column is an ignored
  deploy-skew compatibility column and is scrubbed by migration
- bounded hosted product-feedback rows for explicit structured product feedback
- member-bound hosted phone-call rows for web-owned Retell starts and signed
  Retell function/webhook results
- Kernel-backed hosted computer runs, Live View handoffs, and durable Managed Auth connections
- hosted Stripe receipt/retry state, subscription reconciliation, one-time
  usage-credit reconciliation, and onboarding webhook receipts
- local-agent pairing plus sparse signal/token routes for hosted integrations

Hosted Stripe receipt reconciliation emits one failure-only structured log per
failed attempt. Its closed `stage` vocabulary is `event_retrieval`,
`event_application`, `post_commit`, and `receipt_finalization`. The payload keeps
the existing bounded event suffix and may add only a bounded sanitized error
name, stable error code, sanitized top-level error message, and the existing
Stripe-safe type, raw type, code, decline code, parameter, status, and validated
opaque request-id projection. A top-level retry wrapper may inspect only its
direct cause for those same Stripe-safe fields. The log never includes a raw
error, stack, provider object or payload, member/customer/subscription/payment
identifiers, submitted values, credentials, URLs, paths, or message content;
Stripe request ids are correlation-only.

## Non-goals

- canonical health-data storage
- canonical inbox-capture storage
- vault imports
- proxying provider health payloads through the hosted app
- storing canonical Linq chat captures in Postgres
- storing raw provider webhook bodies or provider tokens in hosted API responses
- turning Cloudflare execution mirrors into a second durable source of product truth

Signed Linq `message.received` payloads accept both supported webhook shapes.
An absent or null `parts` field uses the existing empty-message disposition: Web
records the provider event, acknowledges it without an assistant wake, and emits
a redacted warning containing only bounded shape categories, part counts and
kinds, webhook-version category, outcome, and an event-id suffix. Non-array
`parts` values and unsupported part types still fail closed with the same
redacted warning. Inbound `imessage_app` parts contribute only their documented
fallback text (or a fixed placeholder); app identity, layout, and URL metadata
do not enter the durable mailbox payload or logs. First-contact admission and
blocked-content screening use one shared disposition for that same fallback
text before any signup or group routing, independent of admission mode. An app
card without fallback text remains contentless there rather than receiving the
active-member placeholder. This rule is app-card-specific; legacy media-only
first contacts retain their existing behavior.

The Web proxy rejects referral paths whose `/refer` prefix is immediately
followed by a single-encoded slash or backslash, plus paths beginning with
`/%5C` (case-insensitive percent encoding), before generated page loading.
The root check does not decode paths or queries and excludes the `/%2F` and
`/%255C` families. The narrow matchers and fixed 404 preserve valid referral
paths, encoded query values, normal missing-route handling, homepage negotiation,
and signed API/workflow paths, including workflow token validation.
The isolated production routing fixture requires the fixed `Not Found` body
for `/%5C` and `/%5c`, rather than accepting an ordinary app 404, and uses no
production credentials or full Web build:

```sh
pnpm exec node --import tsx apps/web/scripts/verify-referral-proxy-routing.ts
```

The public homepage also owns the browser fallback for shared response-card
URLs. After hydration, a non-empty `#murph-card=` fragment opens the iPhone App
Store handoff; the client compares only the prefix and presence of a value and
never decodes, displays, stores, logs, or transmits that value. Other homepage
fragments render normally. The compact dialog complements the canonical App
Store identity in Linq's card payload; neither path changes Messages-extension
routing or application authorization.

## Legal and health-permission publication surfaces

Hosted deployments should expose HTML legal pages in addition to downloadable
PDFs:

- `/legal/privacy`
- `/legal/terms`
- `/consumer-health-data-privacy-policy`
- `/legal/health-ai-safety-disclosure`
- `/legal`
- `/subprocessors`
- `/legal/manifest.json`

For Google Health Connect distribution, the Google Play privacy-policy link and
the Health Connect permission flow should point to the same `/legal/privacy`
policy users can reach in product. Health and fitness permissions must be tied
to a clear user benefit, no broader than necessary for the feature, and the
policy must explain collected health/fitness categories, use, storage, sharing,
retention/deletion, and security practices.

## Canonical hosted models

The hosted Prisma schema keeps ownership sharp and nested:

- `HostedMember` is the core member row plus activation/billing status. Its
  nullable assistant model/reasoning fields are the Web-owned execution
  preference for OpenAI. Settings and the input-bound assistant-configuration
  tool share the same transaction and canonical response. Its nullable
  assistant tone, voice, Humor, Push, and Detail columns are only the
  authenticated Settings display/write projection; canonical personality
  preferences remain in `bank/preferences.json`. Settings writes strict sparse
  deltas through the hosted mailbox instead of treating these columns as a
  canonical snapshot. Hosted conversation set/reset uses the signed,
  input-bound Web transaction to update requested personality columns and
  their nullable projection watermarks atomically with a sparse origin-turn
  mailbox event when at least one requested dial applies. The mailbox owner assigns one immutable causal
  sequence across conversation and system lanes, and the canonical companion
  `bank/assistant-preference-mutations.json` retains only per-setting applied
  watermarks. For Humor, Push, and Detail, both owners apply the same
  equality-aware field-local order; timestamps are never conflict authority.
- `HostedMemberIdentity` owns recoverable member identity facts
- `HostedMemberRouting` owns hosted channel routing facts
- `HostedMemberBillingRef` owns Stripe/customer subscription references
- `HostedMemberEmailAuthorization` owns verified-email and sender-authorization facts
- `HostedConsentEvent` and `HostedConsentGrant` own append-only legal consent
  history plus current launch-required and optional feature-consent state
- `HostedMailboxItem`, `HostedMailboxPayload`, and `HostedMailboxLaneCounter`
  own append-only encrypted execution inputs, per-lane progress sequences, and
  the serialized per-member causal sequence carried across lanes. New
  conversation-message rows also store a nullable server-keyed lookup of their
  existing deterministic assistant input id, never the raw id. Web derives the
  configured lookup-key candidates from the callback id and uses the matching
  database projection to bind
  personalization writes to a live member-owned conversation row; it does not
  change the mailbox wire, `sourceRef`, or event id. The same row may hold one
  nullable subscription-action claim as operational metadata. Web claims the
  first action atomically, permits an exact retry, and rejects a conflicting
  action; the claim leaves with the row under existing mailbox retention.
- `HostedWorkspace` owns the latest encrypted checkpoint pointer and redacted
  status projection
- The dedicated runtime-log Postgres database owns bounded redacted observability events
- Temporal orchestrates per-user execution wakeups; Cloudflare only executes or
  wakes a bound runtime and does not own a queue, mailbox cursor, or web-visible
  run recovery ledger
- `HostedAiUsage` owns the canonical hosted usage ledger
- `HostedUsageCreditPurchase` owns the immutable payer, beneficiary, offer,
  frozen Checkout request, and reconciliation state for one intentional
  top-up. `HostedUsageCreditEntry` owns the immutable purchase or referral
  accounting history, `HostedUsageCreditGrant` stores only each positive
  entry's remaining-capacity projection, and `HostedMember` holds only its
  bounded balance/version projection.
- `HostedUsageReferral` owns one explicitly armed personal referrer, frozen
  personal-or-group beneficiary, versioned policy, next-new-group binding,
  bounded provider-neutral qualification evidence, a derived 25-hour
  late-evidence cutoff for bound rows, and terminal reward receipt. Provider
  adapters normalize Linq and Telegram evidence into this Web-owned state; the
  assistant and browser never own attribution or grant authority.
- `HostedProductFeedback` owns assistant-captured structured product feedback
  with only a bounded product-only summary, kind, and optional changelog ids;
  the summary-content policy (de-identification contract and best-effort
  deterministic redaction) is owned by `agent-docs/SECURITY.md`
- `HostedPhoneCall` owns one member-bound Retell phone-call row per real call
  with a bounded call brief, provider call id, status, and final analysis
  result. Briefs and results use member/table/row/field/scope-bound hosted
  secure-box ciphertext exclusively, with a required nonempty encrypted brief
  and an optional encrypted result pending analysis. Direct Linq and Telegram
  calls additionally persist only the bounded
  initiating channel enum. Web resolves that exact current direct-member route
  before provider dispatch and again when the result is ready; it never stores
  a phone number or thread id as call-result routing. Group calls leave the
  discriminator null and retain their existing thread-container authority.
  Exact request-key replay requires the stored discriminator, including null,
  to match. Retell credentials stay in web env, transfer destinations are resolved
  from verified member identity, and raw transcripts/audio are not stored in
  Murph. The call row persists the exact initiating resident-session id for
  request-key idempotency. The reserved `phone_call_scheduled_` request-key
  namespace identifies one canonical direct automation occurrence: Web permits
  that exact member-scoped row to replay across resident-session changes only
  after the encrypted first brief matches exactly. Attended calls retain the
  stricter different-session collision rule, and a changed scheduled brief
  cannot create a second call for the same occurrence. Final analysis appends an
  `assistant.notification.requested` system-mailbox event: Murph composes the
  result in its own voice and proactively messages the member's resolved
  messaging route, and may skip a non-meaningful result (allow-send-or-skip).
  The result JSON is framed as untrusted provider/callee text. The web owner
  bounds the aggregate start path at 40 seconds. Because
  Retell create-call has no documented idempotency contract, a connection or
  timeout ambiguity preserves the durable row as `starting`; the same request
  key never blindly creates another provider call. Exact replays resolve the
  durable row before new-call transfer, encryption, or access
  prerequisites. After the reservation commits, a pointer-only web Workflow is
  armed within the same 40-second aggregate deadline and before Retell dispatch,
  so the durable row remains blocking authority while the bounded Workflow
  reconciles ambiguous starts, provider-id binding failures, unsafe cleanup,
  and terminal provider usage after callback loss.
  Stored-result finalization and terminal Retell usage are sibling obligations
  in that reconciliation pass: a ready result is finalized while usage lookup
  or persistence is still pending, and the Workflow completes only after every
  applicable obligation settles. A known terminal transfer continues through
  its transfer-specific result finalizer independently of usage persistence.
  Immediately before Retell dispatch, web advances the reservation epoch; a
  reconciliation attempt may mutate only the exact epoch it read, preventing an
  older no-match result from releasing a newly dispatched call. Recovery resolves
  the stable Murph metadata id through Retell:
  a unique safe call binds once, an authoritative no-match fails the
  reservation, and provider unavailability retries without another create.
  While start authority or a known unsafe-storage cleanup remains unresolved, a
  different request cannot reserve a second call. An unsafe-storage call retains
  its provider id as failed cleanup authority even when the compensating stop
  succeeds; consultation rejects it,
  and deletion proves the stop before local authority can be removed. A signed
  consultation callback may omit Retell's optional storage field only when its
  provider id is already bound; an unbound row requires explicit safe storage
  before the callback may claim provider authority.
  Account deletion first suspends the member under the same row lock used by
  call reservation, stops known calls in deterministic batches of eight within
  a 35-second aggregate deadline, and asks the existing deletion owner to retry
  while another batch or unresolved reservation remains. The final transaction
  still proves every active or cleanup-pending provider call stopped before
  deleting local call authority or user crypto material.

  Canonical account deletion also inserts one foreign-key-free, KMS-encrypted
  external-cleanup receipt in the same transaction before removing member
  rows. The immediate attempt and hourly external-retention cron share that
  idempotent owner for Cloudflare runner/R2, isolated runtime logs, Temporal
  workflow termination and Stripe-customer cleanup; unconfigured or
  partial targets stay pending, completed targets are skipped, and the receipt
  is removed only after convergence. Temporal completion requires every
  captured runtime workflow to be terminated or confirmed absent. One
  receipt-owned cursor resumes deterministic batches of four at the first
  unconfirmed runtime; progress is immediately eligible to continue, while
  attempts with no progress back off. Predeploy adds that cursor nullable with
  a zero default so existing receipts and old-Web inserts remain compatible;
  after the cursor-aware Web is live and prior functions drain, the contract
  lane rejects any unexpected null before setting `NOT NULL`. Immediate
  cleanup uses one eight-second shared target deadline plus a small
  receipt-settlement margin; hourly retries use a fifteen-second shared target
  deadline and four-receipt concurrency. Cloudflare deadline expiry logs
  informational cleanup-pending metadata and retains its error code and retry
  receipt; other runner deletion failures remain error logs. Cloudflare is
  terminal only when the capability-bearing Worker explicitly confirms
  `deleteAllCompleted`, so a legacy response cannot erase retry ownership.

The 40-second web-owned phone-call start deadline requires the Cloudflare
caller's 45-second protocol floor. Roll out or restore the 45-second Cloudflare
caller and prove runner convergence before deploying a web build that uses the
40-second deadline. A 45-second caller remains compatible with an older web
build; a 30-second caller does not remain compatible with the 40-second web
deadline, so do not roll Cloudflare back below 45 seconds while that web build
is active.

The direct result-channel and durable completion-policy rollout is
consumer-first. The reader-only completion-policy release must be current before
this change can activate any writer. To activate the first reader-plus-writer
release, pause all new phone-call admission and wait the platform's full
configured start-route lifetime so every previously admitted request either
exits or exposes its durable call and Workflow. Keep analyzed-result webhook
ingress live while every result-capable provider call and every phone-call
reconciliation Workflow pinned to a pre-writer deployment settles. Then freeze
that result ingress, wait its full configured route lifetime, and re-prove zero
provider calls, pre-writer Workflows, or other legacy-producer executions before
the writer activates. Vercel Workflow runs retain the deployment that started
them, so elapsed route lifetime alone is not Workflow drain proof. Apply the
additive `result_notification_channel` migration and deploy Web before rolling
out the hosted assistant runner with immediate container rollout. Resume result
ingress and phone-call admission only after the reader-plus-writer Web release is
current. No execution capable of invoking a legacy result producer may survive
the first policy write.

An old runner omits the optional result channel and remains compatible with new
Web. A new runner against old strict Web is rejected before Retell dispatch.
Tracked and generationless manual direct transfers share the durable
completion-policy writer; group normalization disables transfer authority and
is outside this policy evolution. For tracked result delivery, the runner keeps
the existing outbox intent retryable after any provider-terminal outcome until
Web acknowledges the signed terminal callback. Callback retry derives from the
persisted provider receipt or failure, never re-enters Telegram, and repeats
Web's idempotent next-result re-arm when the first response is lost.

Web keeps its generation boundary stronger than the runtime's generic outbox
state: queued ambiguity returns to pending, sending ambiguity is terminal, and
an exact route failure with cumulative no-effect proof returns either queued or
sending to pending. A different definitive runtime failure terminalizes a
queued generation as failed, and provider success from queued is rejected.
After the first durable policy write, this reader-plus-writer Web release is the
operational rollback floor even when no tracked row has a result channel. A
lower reader may accept an existing policy-bearing result, but it must not
produce a new transfer result. Generation-aware Web is an additional rollback
floor while any call stores a non-null result channel: terminal rows still
suppress duplicate analyzed webhooks under generation-scoped keys, while older
Web uses a different key and channel-agnostic routing. The following query
proves only whether generation state exists; a zero count does not prove
encrypted-result compatibility:

```sql
SELECT count(*) AS tracked_phone_call_rows
FROM hosted_phone_call
WHERE result_notification_channel IS NOT NULL;
```

A nonzero result requires continued generation-compatible Web or a separately
reviewed forward migration. Terminal delivery is not authority to delete the
row or declare older Web safe. For an emergency rollback below either floor,
pause all new phone-call admission and drain the full configured start-route
lifetime. Keep analyzed-result webhook ingress live while every result-capable
provider call and deployment-pinned reconciliation run settles. Then freeze and
drain result ingress, re-prove zero legacy-producer execution, and transition.
Prefer a compatible forward deployment. Before rolling the runner below
callback support, also drain every nonterminal tracked call. Post-deploy proof
must cover one consented private Telegram scheduled call, same-channel result
delivery, a route-loss retry, and unchanged group behavior.

- `HostedComputerRun` and `HostedComputerHandoff`
  own member-scoped Kernel profile names, resumable run state, and durable
  `awaiting_user` checkpoints. Assistant dynamic tools receive only run handles;
  `apps/web` owns Kernel lifecycle and encrypted browser capabilities. Awaiting
  runs open through `computer_open`, which creates, reuses, resumes, or safely
  reclaims completed, stale-checkpointed, open, or expired active runs and
  returns current page state. Open or expired handoffs require a newer hidden
  user reply before the agent can resume control. `apps/web` verifies newer
  hosted `conversation.message` mailbox items and delivery context when reply
  proof is required; model-supplied run ids or confirmation text are not proof.
  `computer_act` runs bounded raw Playwright code against the current Kernel
  page, and `computer_os_control` is a bounded mouse/keyboard fallback for page
  surfaces that cannot be operated through Playwright. The agent explicitly
  selects `managed_login` for Kernel Hosted UI plus a durable profile/domain
  connection, or `login` for the existing Live View takeover; CAPTCHA,
  payment, missing-detail, and direct takeover handoffs remain Live View. Murph
  atomically converts a failed Managed Auth checkpoint into a member-bound Live
  View handoff on the same short-lived token when the task browser can be
  restored. The conversion first serializes against the member's conversation
  mailbox ordering row, then atomically writes the current mailbox lane
  sequence to the run's nullable `resumeAfterMailboxLaneSeq` boundary. The
  reconciling `computer_open` request
  remains awaiting, so the mailbox item that discovered the provider failure
  cannot also consume the new Live View checkpoint; only a conversation item
  with a higher lane sequence may resume it, even when transaction timestamps
  do not reflect commit order. Timestamps remain audit metadata. Unmarked
  direct-login and pre-migration rows retain the existing timestamp reply proof
  during the bounded active-run drain and are never reclassified from mutable
  handoff timestamps. For a direct `login` Live View handoff, Done durably
  completes the handoff and returns to the conversation while the existing task
  browser remains the sole profile writer. The next resume that proves a newer
  mailbox item must first claim that exact completed handoff as `checkpointing`
  under the member lock. Only the claim owner may stop the browser so Kernel
  saves the profile, remove a stale deterministic replacement, create and
  publish the replacement, and atomically mark the handoff completed while the
  run becomes `running`. An overlapping open or start request returns a retryable
  checkpoint-in-progress result without calling Kernel. A failed or ambiguous
  replacement retains the `checkpointing` owner; stale-owner recovery can clean
  a deterministic orphan and retry without another login or Done click. Managed
  Auth browser publication and handoff conversion or
  completion commit in one transaction. If both idempotent terminal-write
  attempts return an error, Murph treats the outcome as unknown and leaves the
  handoff checkpointing until durable state can be reread or safely reclaimed;
  it does not provision or delete another task browser in that request. Every
  nonterminal Managed Auth row remains on the provider-aware recovery path,
  including when its inter-request claim is yielded to `open`; generic
  completion and open/resume logic cannot replace, terminally expire, or
  resume it. Read-only failures and nonterminal observations after reclaiming
  a request-local claim yield that claim. `computer_open` reconciles Kernel before any generic
  resume authority and stays awaiting while provider ownership is in progress
  or unknown. Client-link expiry revokes the capability without terminally
  expiring provider-owned work. Repeated pause rotates an idle/open or stale
  recovery row's token hash and link expiry, invalidating the prior token without
  replacing the row or refreshing its claim lease; a fresh controller claim
  keeps its callback token stable. The immutable handoff creation time, rather than
  the mutable claim timestamp, anchors provider-flow correlation across
  stale-claim recovery. Dispatching provider startup remains effect-ambiguous
  even when the first current-flow read is empty, so Murph keeps the row
  checkpointing instead of publishing a fallback writer. Partial detachment is
  reconciled before a stored browser capability can be reused. If reconciliation
  cannot prove that no Managed Auth browser owns the profile, Murph does not
  publish another profile writer. Run-terminal cleanup acquires an exact-CAS
  `cleanup_pending` fence under an identity-only member lock before reading or
  deleting the connection's shared current browser. Cleanup remains available
  for suspended members without reopening foreground computer access. The
  fence blocks replacement runs even after run expiry; only a stale cleanup
  lease can reclaim it, and unrelated finish requests cannot clear it. Final
  Managed Auth failures record only fixed-vocabulary stage and internal
  error-code metadata plus URL validation booleans; handoff tokens, domains,
  connection ids, provider payloads, and browser capability URLs stay out of
  runtime logs, and the best-effort log write is scheduled after the
  user-visible retry redirect. While that failure
  claim remains checkpointing, the handoff page offers only a safe return to
  Murph instead of retrying the Managed Auth controller. Murph does not resize a
  running Kernel browser during takeover; the handoff embeds the existing live
  view and lets Kernel retain the browser viewport it created.
- `hosted_user_crypto_envelope` stores signed wrapped per-user/per-domain root
  envelopes; plaintext roots are never stored
- `hosted_user_crypto_audit` records hosted crypto authority events

## Key environment variables

See `.env.example` for a working template.

Required:

- `DATABASE_URL`
- `HOSTED_DEVICE_ROUTING_INDEX_KEY`
- `HOSTED_APP_SESSION_HMAC_KEY` as a dedicated canonical 32-byte base64url
  key. It remains in use by billing quotes, referrals, device callbacks and
  recovery witnesses after legacy browser sessions retire; keep it Web-only.
- `HOSTED_BETTER_AUTH_SECRET` and `HOSTED_AUTH_STORAGE_KEY`, independent
  canonical 32-byte base64url keys owned only by Web. The first protects the
  session protocol; the second protects pre-member auth records.
- `HOSTED_BETTER_AUTH_ENABLED=true` to issue new login sessions. Pausing
  issuance preserves existing session reads, renewal and logout.

Required for production migrations:

- `DIRECT_DATABASE_URL`

Required for live Labs discovery:

- `JUNCTION_API_KEY`

This is the same canonical Junction credential used by hosted device sync.
Labs discovery keeps the key server-only, targets the code-owned production US
origin, and serves signed
`POST /api/internal/hosted-execution/labs/tool` through one stateless service.
No catalog, query, or ZIP is persisted.

Required for the hosted device-sync lane in addition:

- `JUNCTION_CLIENT_USER_ID_SECRET`
- `JUNCTION_ENV`
- `JUNCTION_REGION`

The production Linq canary's reset and outcome endpoints authenticate GitHub
Actions OIDC for the trusted main-branch canary workflow. The audience is
`https://www.withmurph.ai/linq-production-canary`; the fixed target stays in
`HOSTED_ONBOARDING_LINQ_PRODUCTION_CANARY_PHONE_NUMBER`. Reset tokens are
single-use; status tokens are not consumed. The controller requests a fresh
short-lived token per request and requires job-scoped `id-token: write`.
There is no static bearer path. See
[production canary operations](../../agent-docs/operations/live-provider-canaries.md).

Required for hosted Linq ingress:

- `LINQ_WEBHOOK_SECRET`

Optional but recommended:

- `DEVICE_SYNC_PUBLIC_BASE_URL`
- `DEVICE_SYNC_ALLOWED_MUTATION_ORIGINS`
- `DEVICE_SYNC_ALLOWED_RETURN_ORIGINS`
- `DEVICE_SYNC_TRUSTED_USER_ASSERTION_HEADER`
- `DEVICE_SYNC_TRUSTED_USER_SIGNATURE_HEADER`
- `DEVICE_SYNC_TRUSTED_USER_SIGNING_SECRET`
- `HOSTED_WEB_BASE_URL`
- `MURPH_LABELS_DB_URL` for the shared product labels Postgres database required by `/api/foods` and `/api/supplements`
- `MURPH_DOCTOR_DIRECTORY_DB_URL` for the read-only (pooled) CMS doctor directory database; unset means clinical records search returns no local doctors
- `MURPH_DATA_API_KEY` for server-to-server data API auth on `/api/foods` and `/api/supplements`; hosted Cloudflare owns the same secret for Worker-side injection and the key must not be exposed to browsers or runner env
- `CRON_SECRET`
- `HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK`
- `HOSTED_WEB_CALLBACK_SIGNING_KEY_ID`
- `HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON`

Rollout gates:

- `HOSTED_USAGE_REFERRALS_ENABLED=1` enables referral arming, fresh-group
  binding, and qualification observation. Every other value fails closed. Do
  not enable it until normal migration
  `20260728030000_hosted_usage_referral_credit_entry_constraints` is live, the
  previous Vercel function window has drained, and projection-only contract
  migration
  `20260728031000_resynchronize_hosted_usage_credit_purchase_grants` has
  applied.

Required when hosted computer-use is enabled:

- `KERNEL_API_KEY`
- `HOSTED_COMPUTER_PROFILE_NAMESPACE`, unique per hosted computer-use trust
  boundary. Keep production stable; previews should use a deployment/branch
  namespace or disable the persistent computer-use profile.

The Kernel API key stays in `apps/web` only. Cloudflare-hosted execution reaches
computer-use through signed `web-control.worker` callbacks; neither Cloudflare
nor Codex dynamic tool payloads receive raw Kernel credentials or live-view
URLs.
The HTTPS iframe, HTTPS/WebSocket CSP, and URL validator share one Kernel
live-view policy. It allows `*.kernel.sh` and `*.onkernel.com` on default
port 443 and explicit port 8443. A
Kernel browser session remains available to Web-owned automation when its
optional live-view URL does not match those sources; direct handoff validates
the stored URL before publishing a link, and Managed Auth validates before
converting to its Live View fallback.

## Product label databases

`/api/foods` and `/api/supplements` both require the shared product labels
Postgres database configured by `MURPH_LABELS_DB_URL`; both routes fail closed
when it is unset. Apply the relevant schema under `sql/foods/` or
`sql/supplements/`, import the label data, then use read-only runtime
credentials after import. `MURPH_SUPPLEMENT_DB_URL` is not a runtime fallback.

Product contaminant summaries use the same APIs. Use
`sql/product-tests/import-plasticlist.sh --schema-only` to apply `foods`,
`supplements`, and `product_tests` schemas to every configured labels database
in the same deploy window as contaminant-aware web code. This schema removes
the old threshold-application table, so do not apply it to an environment still
serving the previous contaminant-aware build. Deployment precondition: every web
environment serving `/api/foods` or `/api/supplements` must have
`MURPH_LABELS_DB_URL` configured before this code ships. `--legacy-supplement-db`
is only a one-time schema-preparation helper for old supplement-only databases
during migration; when using it, temporarily assign that database URL to
`MURPH_LABELS_DB_URL`. That mode prepares a column-compatible food foreign-key
target without requiring food search extensions.
`product_tests` rows must link to the exact returned `foods.id` or
`supplements.id`; the lookup layer does not infer contaminants from names,
brands, ingredients, tags, categories, or fuzzy matches. Product-test imports
create source-only observations and never create catalog labels. Reviewed
remaps attach those observations directly to an existing, independently sourced
food or supplement label; a genuinely missing product must first enter through
the normal full-label ingestion path. Those imports are exact measured evidence;
concern alerts require separately curated active `contaminant_thresholds` rows. Daily
exposure screens, such as the BPA one-serving-per-day adult screen, use the
label row's `serving_grams` when it is available instead of storing manual
product-threshold application rows.
Attribution lives under `sql/product-tests/`.

The current search path uses built-in Postgres full-text search plus the
`pg_trgm` extension for indexed name similarity. Public and private food-name
searches share the bounded retrieval path for the roughly two-million-row foods
corpus. Public search keeps at most 250 deduplicated candidates before its
optional comparison-readiness filter and bounded page selection. Food callers
can request an evidence-first order for related comparison choices. That order
checks exact indexed `product_tests.food_id` links inside the bounded candidate
set, then prefers records with a reported package size, then keeps the existing
relevance order. It does not claim sales or usage popularity. Supplement
searches retain their existing ranking path. Food retrieval admits at
most 250 literal exact-name rows and 10,000 GIN full-text matches before
similarity scoring and canonical-key deduplication. A GIN set that reaches
that cap is ranked as admitted; no query orders the whole catalog by name
distance, because that scan cannot finish inside the labels database statement
timeout on the live catalog. When FTS finds nothing, typo recovery admits the
1,000 nearest names that pass the whole-name similarity threshold. The
threshold is the GiST index condition, so the scan reads only eligible names.
Strict-word recovery runs only when no whole name is similar and admits up to
1,000 strict-word matches unordered. The full-text admission preserves
representative choice and canonical diversity across the established
5,000-row boundary; typo recovery ranks only within its nearest-name bound.
Ranking is deterministic
within the admitted set; it is intentionally not an exhaustive whole-catalog
ranking. After deduplication and any evidence, popularity, or comparison filters,
food-name searches apply the complete deterministic order and LIMIT/OFFSET before
computing the internal delivery ordinal. Numbering only the selected page permits
top-N selection; the same order is retained after label and exact-record evidence
joins, including on nonzero-offset pages. Exact IDs and UPCs continue to use direct
lookup paths. On `foods_api_failed` failures from private food lookup, including exact
ID/UPC dispatch and ranked search, the existing safe structured log adds only
the closed `failureStage` value `search_rows` or `contaminant_summary`;
PostgreSQL error codes remain in the existing safe error fields, and SQL/query
text, search values, product data, rows, identifiers, raw error messages, and
stacks remain excluded. No success event is added.

For an existing labels database, run
`psql -f sql/foods/private-search-indexes.sql` with the labels schema owner to
create the foods exact-name-rank and GiST name-rank indexes concurrently before
deploying web code that uses this query shape. The production build preflight
validates both exact definitions plus their live/ready/valid state and fails
closed if the rollout is missing or incomplete.
`IF NOT EXISTS` cannot repair a same-named interrupted or wrong-definition
index. When the preflight reports `not_live` or `wrong_definition`, inspect the
reported fixed name, drop only that index without blocking table writes, and
rerun the rollout:

```sql
DROP INDEX CONCURRENTLY IF EXISTS public.foods_name_rank_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.foods_name_exact_rank_idx;
```

Run only the statement for each reported nonconforming index. Do not drop an
exact live/ready/valid index. Like the create script, concurrent drops must run
outside a transaction.

The supplement payload constraint is additive for existing databases:
`sql/supplements/schema.sql` adds it `NOT VALID`, so it immediately rejects new
invalid inserts and updates without blocking a known legacy corpus restore.
Fresh tables create the constraint as valid. To recover the retained
pre-repair July 2026 corpus, restore it into its legacy table shape, apply the
reusable schema, then run
`sql/supplements/repair-data-quality-2026-07.sh --apply`; that exact guarded
repair validates the constraint after correcting the known rows. It fails by
design against an already-repaired or drifted corpus and must not be replayed
there. For another existing corpus, run the aggregate supplement audit, repair
any proven violations, then validate `supplements_payload_format_check`
explicitly. After this constraint is installed, importer rollback must stay at
or above the first version that bounds and validates the affected payload
fields; an older importer requires an explicit constraint rollback first.

## Public route firewall verification

Before a production build, configure these Production-scoped server values:

- `MURPH_PUBLIC_ROUTES_WAF_REQUIRED=1`
- `MURPH_SIGNUP_REFERRAL_CLAIM_WAF_RULE_ID`
- `HOSTED_WEB_VERCEL_PROJECT_ID`
- optional `HOSTED_WEB_VERCEL_TEAM_ID`
- `HOSTED_WEB_VERCEL_TOKEN`, limited to reading the project's firewall config

The signup-referral claim rule matches only POST paths that start
with `/r/` and end with `/claim`, with a fixed-window per-IP 429 at 10 requests
per 60 seconds. It may follow other scoped active rules but never an active
bypass rule. `pnpm public-routes:waf-check` reads the active Vercel firewall
configuration and fails on disabled firewall, order, condition, algorithm,
key, limit, window, action, or id drift. It never downloads environment values
or prints the provider token or response body.

The hourly `vercel-machine-route-firewall.yml` scheduled check (also manually
dispatchable from trusted main) reads active WAF configuration and project
security with the same three `HOSTED_WEB_VERCEL_*` values; its token needs
read access to both endpoints. Internal routes, provider ingress, Vercel cron
targets, Apple's `/.well-known/apple-app-site-association` fetch, and the
runner-proxied data API paths (`HOSTED_RUNTIME_DATA_API_PATHS`)
are derived from the route tree and shared route constants. Temporary firewall barriers on
machine routes keep the scheduled check red until removed. Live firewall
state is not a PR gate; GitHub's failed-run notification is the alert. Run
`pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/check-vercel-machine-routes.ts`
from the repository root. IP blocks, managed mitigation and attack mode are
conservative conflicts; earlier bypasses do not suppress them. Platform DDoS
mitigation outside the project configuration is not observable by this check.

The Apple association route serves public JSON with a one-hour cache and no
session or redirect. The production app `G9DJH2XUMK.ai.withmurph.app` claims
`/recap/*`, `/g/*`, `/connect/?*` and `/wins/*` through
`applinks.details[].appIDs` and `components`. The body is the same on every host. The proxy
matcher excludes the route; Next's global security headers do not change its
content type or cache policy. No i18n, redirect or trailing-slash override
applies to its canonical URL. The existing `/recap/[gameId]` and `/g/[token]`
pages remain the fallbacks when the app is not installed. The win fallback
renders the same generic handoff for every well-formed reference. App builds before the
game (App Store 1.1.23 and earlier) also claim www and send every universal link
to their Telegram handler, so an invite opened there lands in the app without
the game; builds with the game route `/g/<token>` to the pending invite. The iOS
entitlement and link routing ship separately.

After deploy, check the origin without following redirects and Apple's cached
copy:

```sh
curl -i -A "AASA-Bot/1.0.0" https://www.withmurph.ai/.well-known/apple-app-site-association
curl -i https://app-site-association.cdn-apple.com/a/v1/www.withmurph.ai
```

Expect 200, `application/json`, the production recap and invite body, and no
`Location` or `Set-Cookie` from the origin. Then test a recap link and an invite
link from Messages with and without the compatible app installed.

Provider-owned webhook-admin settings:

Hosted onboarding extras:

- `HOSTED_ONBOARDING_PUBLIC_BASE_URL`
- `HOSTED_ONBOARDING_ALLOWED_MUTATION_ORIGINS` for explicit trusted browser mutation origins. Leave empty in production unless a deliberate first-party frontend origin must mutate the same hosted state; do not include loopback origins in production.
- `HOSTED_CONTACT_PRIVACY_KEYS`
- `HOSTED_DEVICE_ROUTING_INDEX_KEY`
- `HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION`
- `HOSTED_MAILBOX_FINGERPRINT_KEY`
- `RESEND_API_KEY`, `HOSTED_SIGNUP_WELCOME_EMAIL_FROM`, and `HOSTED_SIGNUP_WELCOME_EMAIL_FOUNDER_NAME` enable the plain-text post-activation signup welcome email to the member's verified email address, or to the Stripe checkout email when no verified email is linked yet. Leave any of them unset to disable the send path.
- `HOSTED_SIGNUP_NOTIFICATION_EMAILS` optionally enables a plain-text internal notification to comma-separated recipients after hosted onboarding commits a member activation. Starter enrollment, the Checkout success return, Stripe reconciliation, and Family invite acceptance from the browser, Linq, or Telegram register one post-response task at their first post-commit boundary and share the same canonical-access, durable per-member notification gate. The fixed identity configured by `HOSTED_ONBOARDING_LINQ_PRODUCTION_CANARY_PHONE_NUMBER` is skipped before that gate and is also omitted from operator Growth member reporting and reply-latency email alerts; the protected postdeploy canary workflow remains the owner of its latency SLO. When available, the email uses temporary encrypted context to add approximate network city/region/country, local time, and the exact signup surface. A context-free direct path can label its exact activation surface; batch activation omits source when per-member provenance is unavailable. The email never includes the member ID, request IP, coordinates, or provider event identifiers. Leave the variable unset to disable the internal notification path.
- `HOSTED_SIGNUP_WELCOME_EMAIL_TIMEOUT_MS` optionally bounds the Resend request timeout; the default is 10 seconds.
- `HOSTED_LINQ_ALERT_EMAIL_FROM` and `HOSTED_LINQ_ALERT_EMAILS`, together with
  `RESEND_API_KEY`, enable the shared plain-text operational channel. Stripe
  uses it for metadata-only alerts when a provider rejection aborts a complete
  billing action, for new verified payment-failure events, and for the first
  failed reconciliation attempt. Every verified positive subscription invoice
  or fulfilled usage-credit payment also sends one metadata-only notification
  through this channel. Production must configure all three values: a missing
  configuration or provider failure keeps that payment's existing receipt
  retryable while its already-committed billing result remains intact. Both
  website and iMessage Assistant billing use the same Web-owned Stripe
  services, so there is no separate channel-specific configuration.
- `HOSTED_ONBOARDING_INVITE_TTL_HOURS`
- `HOSTED_ONBOARDING_LINQ_CONVERSATION_PHONE_NUMBERS`
- `HOSTED_ONBOARDING_LINQ_LOCAL_ALLOWED_INBOUND_PHONE_NUMBERS` for local `pnpm dev` or hosted-local runs only. Set this in local env when a development tunnel shares real Linq credentials so non-allowlisted inbound senders are accepted and ignored before mailbox append or assistant wake. Do not set it in production.
- `RETELL_API_KEY`, `RETELL_FROM_NUMBER`, `RETELL_AGENT_ID`,
  `RETELL_AGENT_DATA_STORAGE_SETTING=basic_attributes_only`, and optional
  `RETELL_AGENT_VERSION` (default `latest_published`, so each dashboard publish goes live;
  avoid pinning a number or tag) enable hosted Retell phone calls, signed `ask_murph`
  custom-function verification, and signed Retell lifecycle webhooks. Keep the
  published Retell agent configured for basic-attributes-only storage and point
  function/webhook URLs at the deployed `apps/web` routes.
- `RETELL_WEBHOOK_PUBLIC_BASE_URL` optionally overrides the Retell lifecycle
  webhook origin per created call. Leave it unset in production unless you are
  deliberately overriding the published agent webhook; root `pnpm dev` sets it
  from the managed local public tunnel when that tunnel is running.
- `MURPH_TELEGRAM_USERNAME_OVERRIDE` optionally overrides user-facing Murph Telegram links. It is not a secret and is exposed to the browser bundle so local Vercel dev can point links at a development bot, for example `@murphdevelopment_bot`.
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_MONTHLY`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_EDGE_MONTHLY`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_SEAT_MONTHLY`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_EDGE_SEAT_MONTHLY`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_MAX_SEAT_MONTHLY`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_5_USD`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_10_USD`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_20_USD`
- `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_25_USD`
- `HOSTED_ONBOARDING_STRIPE_PLAN_CHANGE_PORTAL_CONFIGURATION_ID_LAUNCH_MONTHLY` and `HOSTED_ONBOARDING_STRIPE_PLAN_CHANGE_PORTAL_CONFIGURATION_ID_LAUNCH_EDGE_MONTHLY` select the dedicated Customer Portal configurations used for exact immediate plan confirmations. Each configuration enables price updates, invoices prorations immediately, and allows only its exact destination Price because Stripe rejects multiple monthly Prices from the same Product in one configuration.
- `HOSTED_ONBOARDING_STRIPE_FAMILY_PORTAL_CONFIGURATION_ID` optionally selects a dedicated Family Billing Portal configuration.
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `LINQ_API_TOKEN`
- `LINQ_API_BASE_URL`
- `HOSTED_RUNTIME_LATENCY_ALERT_TIME_ZONE` enables the five-minute production
  reply-latency and runtime-progress monitors when the shared Resend
  operational-alert transport is fully configured through `RESEND_API_KEY`,
  `HOSTED_LINQ_ALERT_EMAIL_FROM`, and `HOSTED_LINQ_ALERT_EMAILS`. The historical
  Linq-prefixed email names are shared operational configuration; neither path
  sends through or falls back to Linq/iMessage. The latency monitor uses the
  fixed 60-second alert
  boundary for the first accepted user-visible response: either a progress
  update or the final reply. Completed grouped traces count once by their
  shared Linq delivery, and traces for one in-flight provider request count
  once while unresolved. Progress accepted before 60 seconds suppresses that
  turn; progress at or after the boundary remains alertable. Fresh conversation
  mailbox rows explicitly stamped by the existing AI usage gate are excluded
  before the bounded scan and grouping only while execution remains blocked;
  missing or impossible denial chronology remains alertable. The database-timed
  stamp covers only the conversation sequence window observed by the denying
  fetch or reconciliation. The query derives one latency origin from ingress,
  staging, provider, delivery, and consumption before its 24-hour window and
  row cap; execution that starts after denial is measured from its earliest
  milestone even when ingress is older than that window. The monitor sends
  no alert for scheduled automation turns, including Flex-tier turns, because
  they do not own a user-ingress reply trace. The latency monitor sends one
  email per continuous incident, suppresses sends from 11 PM through 7 AM
  operator-local time, and adds up to ten minutes of stable wake/retry jitter.
  The existing seven-day trace cleanup retires a trace only when both ingress
  and latest activity are stale, so recent resumed work remains observable
  after quiet-hour deferral without extending inactive-trace retention.
  Provider attempts therefore stay at least ten minutes
  apart and spread across more than one five-minute cron tick. A fresh health
  and operator-time recheck before provider admission makes no attempt-state
  change when latency recovered or quiet hours began. Only the exact
  row-version compare-and-swap immediately before Resend advances the
  provider-attempt boundary; a stale evaluation cannot win after another
  incident cycles the singleton back to the same visible status. A known-unsent
  first deferral therefore builds fresh evidence in the morning, while a blocked
  ambiguous retry retains its prior exact body, key, and real attempt time.
  Once a provider call is admitted, healthy scans coalesce for the bounded
  four-minute send lease instead of claiming recovery while the outcome is
  unknown; the first healthy scan after the call settles, fails, or the lease
  expires clears the incident. Persisted evidence remains aggregate
  counts/timings plus sanitized provider failure status in the existing
  operational-alert row.
  The separate progress monitor detects an active runtime whose live
  conversation or system mailbox lane has retained work beyond its durable
  clean-handling high-water for at least 15 minutes. It uses the mailbox
  owner's existing expiry and 14-day retention rules plus the canonical exact
  runtime AI-access decision, including current group-participant authority and
  health-data consent. A conversation
  head with a valid AI-usage denial and no later execution evidence is an
  intentional pause rather than a stall; resumed work ages from its first
  post-denial staging, provider, delivery, or durable consumption milestone.
  The monitor reports aggregate runtime,
  lane, age, and pending-item counts only. It has its own singleton incident
  row, so an active reply-latency incident cannot suppress a newly discovered
  progress stall. While one progress incident remains anomalous, the same row
  sends a fresh aggregate reminder every six hours plus stable jitter,
  including during quiet hours. The first progress alert also bypasses the
  shared quiet-hours deferral. Each fresh reminder claim persists a new
  generation identity
  before Resend, while an ambiguous retry reuses that identity and the exact
  body. The latency monitor remains one email per continuous incident. Recovery
  silently rearms each monitor independently and sends no recovery email.
- `HOSTED_EXECUTION_CONTROL_URL`
- `HOSTED_DEVICE_WEBHOOK_QUEUE_PROVIDERS` is an optional comma-separated
  provider rollout gate for the encrypted Cloudflare Queue transport. Leave it
  empty until the Queue-capable Worker, main Queue, DLQ, and signed Web batch
  callback are live; enable one supported provider at a time.
- `HOSTED_EXECUTION_CONTROL_TIMEOUT_MS`

Hosted managed crypto:

- `HOSTED_CRYPTO_ENV`
- `HOSTED_CRYPTO_GCP_WEB_WRAP_KEY_NAME`
- `HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION`
- `HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM`
- `HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON` and optional
  `HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2` for additional `verify_only` or
  `disabled` authority public keys. Split standby keys across these variables to
  fit the Worker’s per-variable limit. Each key version belongs in one ring.
  Deploy dual verification and the database constraint before activating an
  ML-DSA-65 signer. Retain the previous P-256 key for verification while
  `resignHostedDomainRootEnvelopesBatch` advances by ID. Start another sweep
  after reaching the end to pick up concurrent writes. Once any domain-root
  envelope has an ML-DSA-65 signature, both Web and Cloudflare readers must
  continue accepting P-256 and ML-DSA-65. Before rolling either reader back
  to P-256-only verification, re-sign every ML-DSA-65 envelope with P-256 and
  verify that all stored envelopes have valid P-256 signatures.
- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK` accepts an ML-KEM-768 AKP
  or legacy P-256 public key. Deploy Web and the Cloudflare Worker with support
  for both algorithms and preload the corresponding keys before switching
  either writer. Web writes domain roots and device-webhook messages. The
  Worker also reseals device-webhook messages. Keep dual-reader rollback
  builds for both services while any ML-KEM domain root remains readable or
  any ML-KEM device-webhook message in the queue or DLQ can be read or
  redriven. Retain the previous private key as
  `decrypt_only` on the Worker for historical reads. Run
  `rotateHostedDomainRootsToActiveRecipientBatch` with its returned cursor
  until the cursor is null, then repeat the sweep to pick up conflicts. Each
  replacement ingress or runtime root uses fresh key material and records the
  previous generation as `decrypt_only`.
- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID`
- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON` for additional
  `disabled` Cloudflare automation public keys during standby preload
- The production build runs `hosted-crypto:env-check` before Next.js. It parses
  every configured standby ring through the shared runtime-state acceptance
  contract, rejects active entries, private material in the public ring, and
  any private keyring configured in Web runtime, and reports field-only errors
  without echoing key material. Public-ring entries and JWKs use closed schemas,
  so a sibling `privateJwk` or another ignored field cannot ride into Vercel;
  a duplicate-aware scan runs before `JSON.parse`, and every ring also rejects
  duplicate raw members or identifiers that collide after trimming. Before
  changing a provider, load the three proposed payloads from their approved secret
  stores into the process environment together with the current active IDs and
  the operator-only `HOSTED_CRYPTO_STANDBY_AUTHORITY_KEY_VERSION` and
  `HOSTED_CRYPTO_STANDBY_CLOUDFLARE_AUTOMATION_KEY_ID`, then run
  `pnpm --dir apps/web hosted-crypto:env-check -- --require-complete-preload`;
  complete mode rejects active-ID collisions, requires the intended
  `verify_only` / `disabled` / `decrypt_only` entries, imports the exact
  authority verification PEM, and wraps then unwraps an ephemeral challenge
  through each matched Cloudflare recipient keypair. Keep the two operator-only
  identifiers out of Vercel runtime.
- Record the current ready Vercel production deployment before preload. Deploy
  Web first and prove that its active hosted crypto context still reads the
  current ingress/runtime envelopes before changing the Worker. A failed Web
  proof rolls back to that recorded deployment; a successful build alone is
  not runtime proof.
- production Vercel OIDC / GCP Workload Identity Federation:
  `HOSTED_CRYPTO_GCP_PROJECT_NUMBER`,
  `HOSTED_CRYPTO_GCP_SERVICE_ACCOUNT_EMAIL`,
  `HOSTED_CRYPTO_GCP_WORKLOAD_IDENTITY_POOL_ID`, and
  `HOSTED_CRYPTO_GCP_WORKLOAD_IDENTITY_PROVIDER_ID`
- local/dev escape hatch: `HOSTED_CRYPTO_GCP_ACCESS_TOKEN` with
  `HOSTED_CRYPTO_ALLOW_STATIC_GCP_ACCESS_TOKEN_FOR_DEV=1`; production must use
  Vercel OIDC / GCP Workload Identity Federation
- production IAM setup must stay least-privilege:
  - bind only the Vercel production project/environment principal, for example
    `principal://iam.googleapis.com/projects/<project-number>/locations/global/workloadIdentityPools/<pool-id>/subject/owner:<vercel-team>:project:<vercel-project>:environment:production`;
    do not bind all pool members
  - grant that principal `roles/iam.workloadIdentityUser` on the hosted crypto
    service account so the app can call IAMCredentials `generateAccessToken`
    without a service-account key
  - grant the hosted crypto service account Cloud KMS access only on the
    specific keys it uses: `roles/cloudkms.cryptoKeyEncrypterDecrypter` on
    `HOSTED_CRYPTO_GCP_WEB_WRAP_KEY_NAME` and `roles/cloudkms.signer` on the
    key containing `HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION`
  - do not grant project-wide Owner/Editor, broad Cloud KMS admin, or
    `cloud-platform`-only access as a substitute for the IAM/KMS split
- optional future recipients:
  `HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_JWK`, optional `HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_KEYRING_JSON`,
  `HOSTED_CRYPTO_TEE_RUNTIME_KEY_ID`,
  `HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID`,
  `HOSTED_CRYPTO_RECOVERY_PUBLIC_JWK`, optional `HOSTED_CRYPTO_RECOVERY_PUBLIC_KEYRING_JSON`, and
  `HOSTED_CRYPTO_RECOVERY_KEY_ID`; configure the recovery pair together, and
  configure the TEE runtime public key, key ID, and policy ID together

Hosted AI usage accounting:

- Hosted AI usage rows are recorded locally for allowance, audit, and future billing analysis. The hosted app no longer attaches Stripe usage prices at checkout or posts Stripe meter events.
- GPT-6.2 Astra is an optional managed OpenAI model for active paid individual Edge/Max
  and active Family Edge/Max seats. The existing assistant preference owner enforces
  eligibility on writes and runtime reads; losing Edge/Max access retains the preference
  while using the GPT-6.1 Terra personal-chat default until access returns. Group rooms retain Luna and Sol.
  Astra uses $8 input, $0.40 cache reads, $10 cache writes, and $40 output per
  million tokens. Scheduled Sol and Astra work keeps Flex. Murph estimates their Flex prices at half the 6.2 standard rates pending published rates. Exact requests above 272K
  input use twice the input/cache rates and 1.5 times the output rate. Hosted
  Codex keeps Astra context at 272K, so cumulative turn/subagent usage is charged
  at ordinary rates even when several requests together exceed that threshold.
  Rates: https://developers.openai.com/api/docs/models/gpt-6.2-astra
- Hosted AI included-allowance accounting is app-owned: web prices recorded `HostedAiUsage` rows by canonical model and recorded provider into allowance columns and maintains `HostedAiUsagePeriod` spend snapshots from current hosted billing state. OpenAI usage uses the supported model rate table; previously settled usage retains its original pricing snapshot. Subsequent usage-bearing work is blocked when included capacity and usage credit are both exhausted. The operation that crosses the boundary may finish; its accepted input is not discarded.
- Retell phone calls use the same ledger through a web-internal deterministic row keyed by the Murph call id. Web records Retell's final provider-reported combined cost, including discounts and transfer-leg cost, and never accepts that cost field from the hosted-runtime usage callback. `transfer_ended` and the pre-armed phone-call reconciliation workflow prevent a provisional transfer cost or lost callback from becoming permanent undercounting.
- Usage credit is separate from the included-allowance period. A beneficiary-serialized transaction consumes included capacity first, then purchase/referral grant entries with remaining capacity in FIFO order, while `HostedMember` carries the bounded balance/version hot-path projection. Unused credit carries across allowance periods and does not create subscription entitlement. Stripe refunds and disputes may reverse only purchase-backed entries; earned referral grants are final.
- Web derives one read-only member plan-usage projection from that same allowance resolver and usage ledger for Settings and `murph.plan_usage`. It persists no forecast and performs no Stripe read. `recommendedAction` is thresholded and may return `add_usage` only for eligible direct paid Pulse and Edge members; the authenticated Settings surface exposes the fixed $5, $10, and $25 catalog, including the active Family owner's authorized own-seat target. An opted-in `subscriptionActionQuote` returns current terms for an explicit subscription request even below the threshold; it is not a recommendation or consent. Callers that send the original empty request receive the original response shape with that field omitted.
- Settings keeps the aggregate usage meter as the only current-capacity view. Personal and owner-seat Family checkout success returns reconcile and refresh the authenticated beneficiary's present meter without a confirmation modal or messaging handoff, while one pre-mounted visually hidden polite status region announces fulfillment; only a failed or unresolved return opens compact payment recovery. A personal return with unavailable usage status, another active Family member, and former-member recovery retain one compact close-owned result because their meter is not present; the personal copy confirms durable account credit without claiming current availability. The Family roster owns an exact active-member return without requiring its Manage dialog to open, and closing an off-meter result owns terminal refresh so it cannot disappear before dismissal. A fulfilled purchase starts a fresh 0%-used display window, and later counted usage advances it without changing admission or ledger accounting. Its read-only activity detail leads with compact mission status and reward ownership, keeps requirements and selection dates in a native details disclosure, then shows flat purchase-grant history with added amount, source, and date.
- Usage-credit payment accepts the existing personal self-target, an authenticated active Family owner selecting one exact active unsuspended Family membership, or the existing hosted-group funding target. Family admission re-binds the opaque path selector to the authenticated owner, their active unsuspended group, the exact active member, and that group's canonical `HostedAccountGroupBillingRef` customer. Every flow accepts only a server-owned offer code and single-use request key, re-fetches the configured active one-time Price to verify its exact single-currency amount and shape, and keeps the browser from choosing an arbitrary amount, Price, Customer, payer, beneficiary, grant, or Checkout URL.
- Hosted-group funding offers monthly sponsorship first and one-time contribution second at every current capacity. One-time amount choices use plain `usage` copy and open in the shared bottom drawer on phones, with the contribution action pinned above the safe area, while retaining the centered desktop dialog. Monthly activation freezes one exact $5 purchase plus a payer/group authorization with a $5, $10, $20, or $50 maximum. The durable settlement seam may admit one deterministic exact-$5 refill under the group beneficiary lock when capacity is low; the existing Stripe minute sweep charges it after commit. Pending and fulfilled purchases derive period commitment, unused ledger credit carries forward, and the authorization never stores a balance. Periods roll lazily from the successful activation anchor, including month-end. Payment failure blocks further automatic charges until the authenticated payer follows the private recovery path. A no-navigation pending recovery keeps one focused live status region, performs bounded authenticated management reads, transitions to explicit confirmation, and falls back to a read-only status recheck without starting another payment. Automatic refills create no refill-specific room notification. Assistant-visible group usage exposes only whether a funding ask is timely and the first-party funding URL: low capacity stays quiet while an automatic refill is available or pending, otherwise it uses the ordinary group funding heads-up, and every exhausted room receives the ordinary pause copy plus the link. The funding page separately preserves the single-automatic-sponsor invariant and private payer management.
- Personal, Family, and group funding use Stripe `mode=payment` Checkout with Adaptive Pricing disabled. Current-policy personal and Family purchases resolve the exact Murph billing Subscription whose Customer matches the frozen purchase, then use its attached explicit default card or inherited attached Customer default. Missing, stale, terminal, customer-mismatched, unattached, or legacy Source-only exact-subscription state stays in Checkout, and unrelated Subscriptions never participate. Group funding has no required billing Subscription and may use the attached Customer default or sole attached card only when no legacy Customer default Source exists. Stripe's redisplay setting controls Checkout presentation rather than whether the existing subscription card can fund the payer's explicit top-up. The service creates an unconfirmed PaymentIntent, then rechecks active payer, still-created purchase state, and the current exact personal or Family billing Customer, Subscription, canonical status, suspension state, and last accepted Stripe-event time while durably binding that intent under the payer lock before off-session confirmation. A billing-reference change, deletion, or terminal-state race cancels the unbound intent and never confirms it; after bind, recovery remains tied to that exact intent rather than retargeting. Ambiguous responses remain bound to that exact intent and frozen offer, the browser preserves the original amount/request key for recovery, and authentication or card failure may open Checkout only after verified cancellation. The payer-owned cancel path also resolves a sessionless direct attempt from Settings or a target-conflict surface. Current-policy Checkout asks the payer whether to save the selected method so Stripe may present it in later Checkout flows, but ordinary one-time purchases do not force that choice. Monthly sponsorship activation and recovery retain future-use setup and explicitly accept only Stripe card methods, including wallets that materialize as card methods, because automatic refills derive the exact reusable card from the latest provider-verified explicit sponsorship payment: the ordinal-zero direct activation or a Checkout-backed activation or recovery. One-time contributions retain Dashboard-managed dynamic payment methods. A legacy sponsorship method outside the reusable-card domain returns to explicit recovery without substituting an attached method, and an unbound legacy failed refill upgrades to the current card-only request before opening recovery Checkout. Sessionless automatic refills, card fingerprints, attached-method count, and separate one-time contributions never replace that authority. Murph stores no raw card data and never charges from amount selection alone.
- Family conversion reuses an exact active direct paid or Trial Subscription in place under the owner lock; a Trial ends immediately and Trial-only metadata is cleared. Web and the private Family tool both disclose the current server-owned immediate-conversion terms and require fresh explicit confirmation before ending an active Trial. Automatic phone/email invite capacity carries its normalized target into the capacity owner, which repeats the active-member check under the same lock immediately before Stripe; acceptance repeats admission checks transactionally, while Telegram remains open-seat-only. An accepting member's exact never-paid, owner-only draft is removed only after the invite is claimed and the destination membership is written in the same transaction. A draft with a live Checkout remains a conflict until the authenticated owner uses Settings to retrieve and expire that exact Session outside the transaction; locked revalidation preserves any concurrent completion, replacement, invite, membership, capacity, or billing authority. Suspended direct members retain exact-customer Portal management, inactive Family billing projects a Portal recovery action, and sponsorship payers retain cancellation-only management after beneficiary authority disappears. The first event that recognizes a competing Family-sponsored direct subscription performs exact cancel/refund inspection before local terminalization; complex refund shapes remain support-required.
- A browser return or synchronous PaymentIntent response never grants credit. The existing verified Stripe event receipt owner re-fetches Checkout and line-item facts when present plus the exact PaymentIntent and Charge, then commits at most one purchase grant. After a new grant commits, the same durable Stripe-event retry lane requests the normal runtime recheck so preserved blocked input can resume.
- The purchase schema freezes payer and beneficiary separately. Personal, Family-member, and hosted-group purchases converge on the same append-only beneficiary ledger, Stripe verification, refund/dispute adjustments, status/expire routes, and webhook-only grant path. Family top-ups reuse the active group billing customer; they do not create a personal customer, Family wallet, second ledger, or second credit projection. One payer-wide nonterminal purchase is the ambiguity fence: a conflicting Family target receives no payable URL or retry action, and former-member recovery remains payable only when Settings can show an owner-recognizable frozen beneficiary.
- Conversational usage referrals reserve their fixed server-catalog reward
  against referrer and beneficiary caps when armed, bind only the exact
  referrer's next new group, and freeze pre-expiry qualification in the
  provider-ingress transaction. Bound commitments remain reserved for a
  25-hour late-evidence grace before referrer-serialized expiry becomes final.
  The assistant-facing reward label is a server-owned estimate of additional
  Murph usage days derived from the persisted grant and policy basis. It is
  never translated into a message count or calendar/trial duration. Exact
  qualification counters remain server-only.
  The standalone five-minute recovery cron is the normal settlement owner for
  attributed stable-link activations. Conversational referrals also use
  immediate post-commit reconciliation, and that same cron converges on one
  final referral grant and one atomic source-mailbox celebration fence.
  Recovery selects each lane containing a live pending celebration and
  re-signals only its first live item above the canonical lane-consumption
  cursor. Live-row filtering skips retention-old or expired prefixes. That head
  may be an earlier non-referral predecessor, so a failed Temporal signal remains
  recoverable in ordinary lane order while the existing no-progress backoff
  coalesces repeat passes. Web does not read or rewrite encrypted payloads. If an
  authority-less legacy direct-Linq wake was already imported,
  the local runtime reasserts its frozen target through Web's existing route
  owner before model work. An exact live match continues through the normal
  audience and provider-entry guards, a definitive stale match ends without a
  send so ordered work advances, and unavailable authority retains normal
  retry. Personal arming freezes only the source channel, blinded exact-thread
  locator, and directness fact; celebration requires the same direct thread,
  and personal Linq delivery uses an explicit source target that cannot fall
  back to a newer home route. Group celebration carries live thread authority.
  The isolated completion formatter
  receives only resolved tone, Humor, and Unhinged values, never transcript
  history.
  Durable celebration copy is unnamed. Unlinked Telegram group evidence stays
  silent and outside assistant access; direct setup behavior is unchanged.
- Web owns the separate `murph.subscription` callback for an explicit private member choice to start an eligible paid plan or change an existing paid plan. It binds the runtime-supplied accepted input id to the callback member, atomically claims the first action on that existing mailbox row, re-derives current eligibility, and delegates to the existing billing services. An exact retry is allowed and a conflicting action fails closed. Starter-to-paid activation uses the ordinary Stripe-hosted checkout boundary; paid plan changes retain their existing Customer Portal or schedule owner. No custom checkout or second billing owner is introduced.
- Homepage period facts come from the same allowance owner. Spend accounting ensure-creates a fresh billing or calendar period inside the spend transaction, with no reset cron.
- Web applies the composed access-and-usage gate in runtime reconciliation and
  mailbox fetch/payload routes before exhausted work reaches the runner.
  Reconciliation uses the existing read-first allowance gate: successful checks
  neither lock members nor create usage periods, while denials are confirmed
  through the mutating owner before notices or blocked decisions. Spend
  accounting remains responsible for creating missing periods.
  Reconciliation reads both mailbox lanes' high-water and effective consumed
  sequences in one payload-free statement using the mailbox fetch projection's
  existing retention and expiry predicates. Its four indexed, one-row lane
  probes use one checkout; the system frontier retains its separate live read.
  Temporal owns only the resulting blocked orchestration facts; Cloudflare
  receives no billing or credit projection. Runtime usage is recorded after it
  exists.
- Assistant usage recording may carry the exact authority-bound originating Linq group route for a proactive thread-cap crossing notice. Web reuses the existing claimed Linq delivery path, never derives a group target from personal home routing, and keeps the next-inbound gate notice as the backstop when the target is missing or ambiguous.
- Starter access uses the same enforced allowance system with one non-expiring $4.50 ledger grant and a lifetime usage meter. Account age and historical trial timestamps are not admission inputs. Paid phase remains authoritative for recurring plan allowance, while purchased and referral credit continue to compose through the same credit ledger.
- Included-allowance accounting starts from the deployment that enables allowance accounting on imports. Existing current-period usage rows are not backfilled by default.

`apps/web` records every hosted assistant usage row by member in `HostedAiUsage`.
The retired Stripe meter metadata, normalization and retry writes are removed.
Existing database defaults preserve dormant columns until the separate contract
cleanup documented in [runtime ownership](../../agent-docs/references/hosted-postgres-runtime.md#deferred-schema-contract-cleanup). The hosted allowance owner reads web-owned spend
and the local credit projection for admission, projection, and notices.

Hosted sign-in uses the first-party email, phone and Telegram routes. Missing
issuance or delivery configuration returns the existing retryable unavailable
state; current sessions do not require new-code delivery to remain usable.

### Local Stripe webhook listener

`pnpm dev` auto-launches `stripe listen --forward-to http://<web-host>:<web-port>/api/hosted-onboarding/stripe/webhook`
and captures the listener's live `whsec_...` signing secret from its startup
output. The captured secret is injected into the web dev child's env as
`STRIPE_WEBHOOK_SECRET` before Next.js boots, so hosted onboarding checkout
works locally without a second terminal.

- The listener's signing secret is per-developer (tied to each operator's
  Stripe CLI login), so sharing a single `STRIPE_WEBHOOK_SECRET` in Vercel
  Development env does not work for a multi-dev team. Remove that value from
  Vercel Development so the captured secret takes over.
- An explicit shell `STRIPE_WEBHOOK_SECRET` or repo-root `.env`
  `STRIPE_WEBHOOK_SECRET` is preserved over the captured value. A stale value
  that would otherwise arrive only through `vercel env pull` is discarded.
- If the Stripe CLI is not on `PATH`, the orchestrator logs an actionable
  warning (`brew install stripe/stripe-cli/stripe`) and continues without the
  listener. Hosted onboarding checkout will fail locally until the CLI is
  installed or `STRIPE_WEBHOOK_SECRET` is set explicitly.
- The listener runs alongside `cloudflare` and `web` but is treated as an
  ancillary process: if it exits post-startup, the orchestrator logs a
  degraded-mode warning and keeps the rest of the stack running. Restart
  `pnpm dev` to recover webhook forwarding.
- Set `MURPH_DEV_SKIP_STRIPE_LISTEN=1` to fully opt out of the auto-listener
  (for example, when running integration tests with a mocked webhook surface).
- Captured secret bytes are redacted before they reach the orchestrator's
  stdout pipe, stderr pipe, and output-tail buffers, so operator logs never
  contain the live `whsec_...`.

#### Full local test-mode Checkout

The local hosted signup and usage-credit flows use real Stripe Checkout against
Stripe's test environment; they do not use an in-process fake checkout service.
To complete either flow without moving real money:

1. Configure test-mode Stripe values in `.tmp/.env.hosted-local-stripe`,
   `apps/web/.env.local`, or shell env:
   - `STRIPE_SECRET_KEY=sk_test_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_MONTHLY=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_EDGE_MONTHLY=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_SEAT_MONTHLY=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_EDGE_SEAT_MONTHLY=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_MAX_SEAT_MONTHLY=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_5_USD=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_10_USD=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_20_USD=price_...`
   - `HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_25_USD=price_...`
2. Install and log in to the Stripe CLI once with `stripe login`.
3. Run root `pnpm dev` without `MURPH_DEV_SKIP_STRIPE_LISTEN=1`; the dev
   orchestrator starts `stripe listen` and injects the captured
   `STRIPE_WEBHOOK_SECRET` into the web process.
4. Use a real hosted onboarding invite for subscription Checkout, or sign in as
   an active paid Pulse/Edge member and open **Add usage** in Settings. The
   dev-only `/join/<inviteCode>?preview=checkout` URL is only a UI preview;
   pressing its checkout button still calls the real checkout API.
5. On the Stripe-hosted Checkout page, use Stripe's interactive test card
   `4242 4242 4242 4242` with any future expiration date and any three-digit
   CVC. Stripe test cards are valid only in test environments.

Root `pnpm dev` loads Stripe env in this precedence order: repo-root `.env`,
Vercel Development env, `apps/web/.env`, `apps/web/.env.local`,
`.tmp/.env.hosted-local-stripe`, then the shell env. Local dev refuses
`sk_live_...` and `rk_live_...` keys by default so test checkout cannot
accidentally move real money; set `MURPH_DEV_ALLOW_LIVE_STRIPE=1` only for an
intentional live-mode local run.

Stripe's docs for this contract are:

- Test environments do not make actual charges or move real money:
  https://docs.stripe.com/testing-use-cases
- Interactive test cards require test API keys:
  https://docs.stripe.com/testing
- `stripe listen --forward-to ...` forwards sandbox events locally and prints
  the signing secret used for webhook signature verification:
  https://docs.stripe.com/stripe-cli/use-cli

## Hosted public origin and Cloudflare callback auth

This section is the operator-facing contract for hosted public origin and the
narrow Cloudflare-to-web signed callback surface.

Public origin precedence:

- `HOSTED_ONBOARDING_PUBLIC_BASE_URL` wins for invite and join links
- otherwise `HOSTED_WEB_BASE_URL` is the canonical hosted-web public base URL
- on Vercel, when neither explicit hosted public-base env is set, `apps/web`
  falls back to `VERCEL_PROJECT_PRODUCTION_URL`
- `DEVICE_SYNC_PUBLIC_BASE_URL` may override the provider-facing callback and
  webhook path for hosted device sync, but its hostname must match the
  first-party hosted app-session hostname; when unset, `apps/web` derives the
  base as `<canonical hosted public origin>/api/device-sync`

Hosted public-base constraints:

- `HOSTED_ONBOARDING_PUBLIC_BASE_URL`, `HOSTED_WEB_BASE_URL`, and the
  `VERCEL_PROJECT_PRODUCTION_URL` fallback are origin-only values. Do not set
  them to subpaths such as `https://example.test/app`.
- `DEVICE_SYNC_PUBLIC_BASE_URL` remains the one explicit callback-base override
  that may include its `/api/device-sync` path because that route base is part
  of the device-sync provider contract. It is not a split-host escape hatch:
  hosted browser OAuth start fails before OAuth state or provider authorization
  when its hostname differs from the hostname serving the authenticated start
  request.

Callback auth contract:

- hosted browser start sets one 15-minute host-only callback proof bound to the
  provider, OAuth state, member, and app-session generation
- callback GET requires that proof and active session, passes the exact member
  as `expectedOwnerId` before shared ingress can consume state or exchange a
  code, and redirects back into the app without an interstitial
- a callback without its initiating-browser proof consumes only the OAuth state
  and redirects to Connect, preventing later relay into the member's signed-in
  browser
- the provider callback hostname must match the hostname that served the
  authenticated browser start; the `__Host-` app-session and callback-proof
  cookies remain host-only, and Murph does not add a Domain cookie or
  member-bound handoff to bridge separate hosts
- Web build validation resolves the effective callback with runtime precedence,
  including an unset `DEVICE_SYNC_PUBLIC_BASE_URL`; Cloudflare preflight can
  verify only an explicit override because it does not own the derived Web value
- `apps/web` verifies narrow Cloudflare-signed internal callbacks with
  `HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK`
- `HOSTED_WEB_CALLBACK_SIGNING_KEY_ID` selects the active callback key id and
  defaults to `v1`
- `HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON` is the optional
  `{ keyId: publicJwk }` verification keyring for staged rotation. Preload the
  P-256 public key under `v1` and the ML-DSA-65 public key under `v2` on
  both Web and Cloudflare. Once both verifiers accept both IDs, switch Web's
  `HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK` and `HOSTED_WEB_CALLBACK_SIGNING_KEY_ID`
  together. Switch `HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK` and
  `HOSTED_WEB_CALLBACK_SIGNING_KEY_ID` together on each signer. Retain `v1`
  on both verifiers until Cloudflare, Temporal, and smoke tooling have switched
  and the last `v1` callbacks have expired.
- `apps/cloudflare` signs those callbacks with
  `HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK`
- `HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK` stays in the Cloudflare worker
  boundary; the isolated execution child talks back through the worker-owned
  `web-control.worker` proxy instead of receiving the signing key directly
- after signature, key-id, timestamp/freshness, method/path/search/member, and
  payload binding succeed, `apps/web` consumes the SHA-256 nonce with one
  primary-Postgres insert; the `nonce_hash` primary-key conflict rejects a
  replay, and callback admission never sweeps expired rows
- `GET /api/internal/hosted-orchestration/temporal-worker/binding-admission`
  is the memberless exception for production Temporal worker startup. It binds
  the signature to a null member, rejects a presented member header, consumes
  the nonce under a reserved system owner in the same replay table, and returns
  only the `bindings-v1` Web owner/key identity with `Cache-Control: no-store`.
- the dedicated hourly nonce-retention cron removes only strictly expired nonce
  rows in bounded `expires_at`, `nonce_hash` order with `FOR UPDATE SKIP LOCKED`;
  it finishes the small browser-assertion nonce lane first so callback catch-up
  cannot starve that owner;
  each statement remains capped at 5,000 rows, while callback nonces alone use
  a 100-times-higher max-batch ceiling to drain sustained control-plane volume.
  It runs at minute 5 with an explicit 800-second duration, independently of
  the control-plane, external-provider, and runtime-maintenance crons; a
  caught-up hour still stops after the first short batch. Account deletion
  still independently deletes the member's nonce rows
- the other retention routes are staggered and independently bounded:
  `/api/internal/hosted-execution/retention/control-plane/cron` at minute 20
  for ordinary primary-database cleanup,
  `/api/internal/hosted-execution/retention/external/cron` every five minutes
  starting at minute 2 for consent stop redrive, account, computer and runtime
  resource cleanup, then consent cleanup redrive after the one-hour grace, and
  `/api/internal/hosted-execution/retention/runtime/cron` at minute 50 for
  runtime signals followed by best-effort isolated diagnostic-log cleanup. Each has a 300-second
  duration; none invokes the nonce owner
- Runtime resource cleanup warns once per caught failure with the static message
  `Hosted runtime resource cleanup failed.` and only `resourceKind` (`snapshot`,
  `replica`, `legacy_snapshot`, `media`, `unknown`), `stage` (`parse`, `purge`,
  `acknowledge`), `errorCategory` (`timeout`, `abort`, `http`, `validation`,
  `database`, `other`), optional integer `httpStatus` (100–599), and optional
  `resourceFingerprint` for snapshot, replica, and legacy-snapshot orphans.
  The fingerprint is the full lowercase SHA-256 hex of the UTF-8 encoding of
  `JSON.stringify(["murph.runtime-resource-cleanup.orphan.v1", userId, kind, resourceId, String(revision)])`.
  Only own data properties with nonempty primitive string identities and a
  positive primitive bigint revision qualify; invalid or unreadable identities
  and hash failures omit the fingerprint. Authorized read-only canonical-row
  inspection can recompute it and check that exact revision's `purgedAt`;
  aggregate backlog clearance or a different revision cannot prove recovery.
  Media warnings retain request context only. No raw identities, paths, contents,
  secrets, or error/provider data are logged. Hashing occurs only for existing
  orphan warnings (at most 50 per sweep), with cost linear in identity bytes and
  one fixed 64-character value per resource generation, reused across retries.
  Success, disabled, and deadline-skipped work stay quiet. Diagnostic
  inspection/logging failures cannot change claims, counts, fences, retry timing,
  or failure propagation.
- Hosted member private fields, device-sync credentials, mailbox payloads, and
  runtime execution state use signed hosted domain-root secure-box envelopes;
  lookup fingerprints/indexes use separate HMAC-only keys.
- The generic hosted-mailbox append validates a durable dedupe replay before
  crypto preparation, then warms the exact active ingress root before opening
  its transaction. Its prepared transaction surface locks and re-reads root
  authority and seals only from that scoped cache entry, with one full retry on
  typed root drift. Legacy transaction append surfaces remain for separately
  migrated callers and are not the transaction-safe generic entrypoint.
- `POST /api/internal/hosted-runtime/owner-released` remains the legacy signed,
  zero-body completion handoff. Exact callbacks send `runtime_owner_released`;
  pointerless callbacks use `runtime_recheck_requested`. The optional legacy
  positive-edge query is accepted but no longer gates signaling. Web performs
  no actionability pre-read. The modern owner route emits the exact attempt hint
  only after a successful final-release CAS, through Next `after` with the
  existing two-second budget. Early completion and stale retries do not signal.
  Every attempt-ended hint invalidates the workflow wait; only matching identity
  clears accepted ownership. Checkpoints only persist facts and never signal.
  Deploy workflow support, then runtime wake servicing and warm-invocation drain,
  then Web. See the [orchestration contract](../../agent-docs/references/hosted-temporal-orchestration.md#attempt-ended-reconciliation).

When you set `DEVICE_SYNC_PUBLIC_BASE_URL`, use the same stable production
hostname as every first-party hosted app-session URL that can serve the OAuth
start; the callback path may differ. Do not use a separate device-sync subdomain
or an ephemeral preview deployment URL as a long-lived provider callback or
webhook base. Web build validation and the browser start boundary reject a
hostname mismatch before provider authorization begins.

### Direct Linq preparation diagnostics

The existing `hosted-onboarding.webhook.thread-routing-preparation-retry`
diagnostic and failed Linq planning, service, and route timing records include
`directLinqMailboxPreparationReason` only for a typed
`HOSTED_THREAD_ROUTE_PREPARATION_REQUIRED` error targeting
`direct_linq_mailbox`. Its closed vocabulary is `control-root`,
`home-chat-owner`, `ingress-root`, `member`, `routing`, or `thread-route`.
Unknown, malformed, unrelated, and unreadable metadata omits the field; error
messages, causes, and other details are never projected. The field distinguishes
the existing preparation checks without adding events, I/O, retries, or state.
Provider redelivery success alone does not identify the original stale fact.

### Vault-share delivery deferral diagnostics

`POST /api/internal/hosted-runtime/vault-share/deliver` emits at most one
best-effort warning per deferred request with schema
`murph.hosted-vault-share-delivery-deferred.v1`. Its only other field, `reason`,
is `pagination_generation_changed`, `stale_generation_unmaterialized`,
`inactive_generation_unmaterialized`, or `replacement_no_active_share`.
The last value identifies a guarded replacement result, not its deeper cause.
Successful requests emit no new diagnostic. The record contains no identifiers,
projection kinds, content, versions, counts, credentials or error prose; the
existing request log supplies correlation. Logging failure preserves the same
generic retryable response. No new reads, writes, retries or network work occur.

### Linq provider dispatch claims

The signed `POST /api/internal/hosted-runtime/linq-egress/engagement` callback
returns HTTP 200 with `providerDispatchClaimed: false` when the dispatch fence
already exists. This is an expected claim result, not a route failure or proof
of delivery. Current authority and egress checks still run before returning it.
The runtime permits replay only for provider-idempotent sends; non-idempotent
voice and reaction effects remain confirmation-pending without provider re-entry.
Runtime support for the legacy `HOSTED_LINQ_PROVIDER_DISPATCH_ALREADY_STARTED`
409 remains for Web rollback compatibility.

Member-route `HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH` warnings include the
private `linqRouteAuthorityMismatchReason` from the existing rejection site:
`durable_thread_container_mismatch`, `durable_target_missing`,
`requested_target_missing`, `member_routing_missing`, `target_not_owned`,
`pending_recipient_invalid`, `member_identity_missing`, or
`member_recipient_invalid`. The projection guard reports its first failed check,
in the existing short-circuit order:

- `route_projection_chat_missing`: normalized private chat is absent.
- `route_projection_chat_lookup_key_missing`: normalized chat lookup key is absent.
- `route_projection_chat_lookup_key_mismatch`: chat does not match its lookup key.
- `route_projection_sender_phone_missing_or_invalid`: a line lookup key exists but the sender normalizes to null.
- `route_projection_sender_lookup_key_mismatch`: sender does not match the existing line lookup key.

The sender checks remain conditional on a non-null line lookup key. The reader
also accepts legacy `route_projection_mismatch` values. These reasons identify
failed predicates, not functional root causes. The durable-target check is
defensive because the current reader
rejects empty targets before returning a durable route. The closed reader omits
malformed metadata without getters or coercion. No values or identifiers enter
the diagnostic; error names, public 403 JSON, checks, reads, and provider admission
are unchanged. The separate route assertion and later resolved-route guard do
not emit this reason.

### Workspace read timing

`GET /api/internal/hosted-workspace` records content-free
`hosted-workspace.read.timing` diagnostics for the first request in a module,
failed requests, and requests with at least 250 ms of handler work or verified
signed-request age at handler entry. It measures authentication, workspace,
assistant configuration, usage and response preparation through the existing
Prisma operation and pool-acquisition collectors. The three reads overlap:
their durations and the database/pool totals must not be added to request time.
An early read failure records unfinished sibling phases without waiting for them
or replacing the original failure.

Optional `murph_workspace_*` Server-Timing fields describe completed phases and
handler total. Signed-request age includes transport, startup and clock skew;
first-module status is not proof of a platform cold start. Query/pool samples
are capped at 24, with aggregate counts and durations. No request, member,
credential, SQL parameter, row content or error prose enters this event.
Diagnostics add no database or network work and cannot change response behavior.

A processing action of `started` means a new invocation, not necessarily a new
container. The existing container-ready event's `startMode` and
`readinessLatencyMs` establish native warmth; a retained member target is
considered before pristine standby allocation. A warm target still needs the
fresh workspace, configuration and usage callback before invocation.

### Mailbox fetch timing

Mailbox reads use the allowance owner's narrow Family sponsorship projection,
with sponsorship and billing-period fields joined in one SQL statement. The
allowance reader imports plan constants from `billing-plans`, not the Family
mutation workflow, so checking messages does not initialize its Stripe, email,
or Temporal signaling dependencies. Active membership, group access, tier
validation and billing-period fallback remain owned by the allowance reader.

`/api/internal/hosted-mailbox/fetch` emits one content-free
`hosted-mailbox.fetch.timing` record for the first request in a module instance,
a failed request, or a request with at least 250 ms of handler work or verified
signed-request age at handler entry. Fast later requests remain quiet.

`phaseMs` separates authentication (including replay-nonce persistence), parsing,
transaction acquisition, runtime authority locks/reads, member projection, access,
mailbox projection, usage, response projection, transaction finish, optional group
presentation, ingress-envelope verification, and serialization. `failedPhase`
retains the failing phase even when the transaction rolls back afterward.
`totalMs` stops when the handler constructs its response; it excludes framework
response flushing and network transport.

`poolAcquireMs` records actual pg checkouts, including new connection setup or
pool queuing. Matching `poolBeforeAcquire` counts show idle/total connections and
queued requests at checkout start. These help distinguish an empty pool from
contention but do not independently measure TCP, TLS, or server-side waits.
`dbNN.<model>.<operation>` gives query wall time without SQL, parameters or row
contents. The record includes at most 24 operations and 24 pool samples plus
aggregate counts/totals. Pool durations overlap query and transaction phase
durations: do not add them together. The authority phase includes lock waits and
SQL/network work, rather than claiming a pure server lock-wait measurement.

`handlerStartedAt` and verified `signedAt` support platform-log correlation.
`signedRequestToHandlerMs` also includes transport and inter-host clock skew;
`firstRequestInModule` is not a Vercel cold-start verdict. Request bodies, member
and attempt identifiers, nonce values, signatures and error prose are excluded.
Diagnostics add no database writes or network requests and logging failure cannot
replace the response or original error.

Google auth and Vercel OIDC load only for real KMS operations. Ingress-envelope
reads verify signatures locally without evaluating those SDKs. The four KMS
operations use bounded HTTPS REST requests; the KMS RPC SDK, generated protobuf
and gRPC initialization are absent from this path. Google auth still owns
Workload Identity token refresh and sharing between concurrent operations.

Concurrent first operations share auth client construction inside the existing
`sdk_initialize` deadline/cancellation boundary. The `kms_rpc` duration includes
auth header acquisition, HTTP transport and bounded response consumption. REST
uses base64 bytes and decimal CRC32C strings; resource binding, verification
flags and response integrity checks remain mandatory. Redirects are rejected,
response bodies are capped at 128 KiB, and caller/attempt cancellation aborts
fetch and response consumption. Known connection failures and HTTP 503/504
without a valid Google status map to the existing transient/deadline reasons;
only decrypt may retry once within its existing aggregate deadline. Certificate,
auth, quota, malformed-response and integrity failures remain terminal.

The existing Web control connection owner records `hosted-control.connect.timing`
for a failed connection or setup taking at least 250 ms. It records only elapsed
milliseconds, TLS presence and completion, never destinations or error prose.
This measures new connection setup, not request handling, reused sockets or
cross-host clock skew. It adds no requests or waits, and logger failure cannot
prevent connection completion.

This is Web-only, requires no migration or Worker rollout order, and preserves
the existing response contract. After deployment, compare first-operation crypto
and control-connection records with webhook-to-typing milestones. Local import
benchmarks alone do not establish production latency savings.

### Vercel source previews

For an authorized source preview, run from the repository root of the task
checkout already linked to the hosted Web Vercel project. Keep the project's
configured root directory at `apps/web` so the upload includes workspace owners
and Vercel builds the Web app:

```sh
vercel deploy --yes --target=preview --archive=tgz --no-wait
```

Use archive mode for this monorepo: its source tree can exceed Vercel's
[15,000-file CLI upload limit](https://vercel.com/docs/limits#files).
The [archive option](https://vercel.com/docs/cli/deploy#archive) compresses the
deployment source before upload. The command uses the existing project link
and credentials; `--no-wait` returns before the build finishes, so verify the
preview's completed build before using it as review evidence.

### Vercel setup

Set these under `Settings -> Environment Variables` in the Vercel project that
deploys `apps/web`. Production is the minimum.

Keep `MURPH_ANDROID_APP_ENABLED` unset or set to `0` until the Android app is
public. Only the exact value `1` reveals Android-only Connect Devices and design
catalog content. Enabling the complete journey also requires the same flag in
the Cloudflare GitHub Environment so new runner containers receive matching
assistant guidance; follow the tandem activation order in `apps/cloudflare/DEPLOY.md`.

Provision the Web-only authentication keys before deploying the additive
first-party reader. Follow [the authentication rollout owner](../../docs/hosted-auth-migration.md)
for issuance activation, native continuity, generated-deployment protection,
protected-account qualification and the final schema contract migration.
The adoption release preserves existing valid browser sessions and exchanges
valid, already-bound native authority for the same canonical member. The
retirement release can deploy only after those compatibility obligations drain;
it does not itself establish that users have migrated.

The existing production deployment-protection and exact-deployment verifiers
remain required before contraction. Drain incompatible functions and workers,
then use the existing postdeploy contract-migration lane. Pausing issuance must
preserve first-party session reads, renewal and logout. Once contraction commits,
older schema-dependent releases are below the rollback floor; repair forward
with a compatible build. No production activation or rollback is implied by a PR.

- Enable Vercel OIDC so the app-local hosted-execution auth adapter can present
  workload identity to Cloudflare on dispatch and status requests.
- Set `CRON_SECRET` for the hosted cron routes under `/api/internal/**/cron`.
- To receive reply-latency and runtime-progress emails, configure `RESEND_API_KEY`,
  `HOSTED_LINQ_ALERT_EMAIL_FROM`, and `HOSTED_LINQ_ALERT_EMAILS`, then set
  `HOSTED_RUNTIME_LATENCY_ALERT_TIME_ZONE` to the operator's IANA time zone.
  The time zone is the monitor opt-in: without it the monitor stays disabled;
  with it, incomplete Resend email config or an invalid time zone fails the
  cron visibly. The latency path has no Linq/iMessage fallback.
- The same `RESEND_API_KEY`, `HOSTED_LINQ_ALERT_EMAIL_FROM`, and
  `HOSTED_LINQ_ALERT_EMAILS` configuration enables Stripe failure alerts and
  positive-payment notifications. No time-zone setting is required. Confirm
  that the Stripe webhook endpoint subscribes to positive `invoice.paid`,
  `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  and `payment_intent.succeeded` events as well as
  `checkout.session.async_payment_failed`, `payment_intent.payment_failed`,
  `invoice.payment_failed`, and `invoice.finalization_failed`. Positive
  `invoice.paid` events with `billing_reason: subscription_cycle` still drive
  billing reconciliation but intentionally do not send a positive-payment
  notification. Checkout action owners cover mandatory
  price reads, customer provisioning, saved-card preparation, and Checkout
  Session create/resume. Paid-plan upgrades, paid-trial transitions, and
  scheduled plan switches use the same complete-action ownership. An owner
  emails only when the provider rejection aborts the action; recovered reads,
  replays, and cleanup races remain diagnostic logs.
  Family retries bind alerts to the current replacement attempt, and explicit
  group-sponsorship recovery reports only when its own provider-backed checkout
  terminates; a no-charge reactivation stays silent. The final Family redirect
  Session read reports a provider rejection only for a still-current blind
  Session binding, keeping unknown or stale public IDs silent. Paid Family
  capacity changes reuse their exact Stripe update identity for alert replay;
  member-tier swaps reuse the persisted transition identity. Successful,
  already-applied, and domain-only outcomes schedule no email. Provider
  adapters retain only a validated opaque Stripe request id in a frozen
  non-serialized correlation record so distinct failed requests remain distinct
  emails; client-visible error details still expose presence only. The parser
  is dependency-free so production migration line sync and standalone Stripe
  tooling can continue importing the general onboarding runtime under ordinary
  Node conditions.
  Positive invoice and fulfilled usage-credit events send one privacy-safe
  operator email from the existing receipt after canonical reconciliation.
  An activation attempt retains its exact mailbox pointers on that receipt in
  the same transaction as activation. Every positive-payment attempt restores
  and hands those pointers to the existing runtime-wake owner before
  notification work, including a retry where the email sent marker already
  exists. Provider, configuration, sent-marker, or receipt-completion failure
  can therefore leave delivery pending without losing the activation retry
  target. The receipt-local sent marker plus provider idempotency prevents a
  later replay from sending twice. Deploy the additive
  `payment_notification_email_sent_at` column before or with the Web build.
- Configure the hosted public-origin envs and `HOSTED_WEB_CALLBACK_SIGNING_*`
  values exactly as described above.
- Set `HOSTED_ONBOARDING_LINQ_CONVERSATION_PHONE_NUMBERS`.
- Set `DEVICE_SYNC_TRUSTED_USER_SIGNING_SECRET` to the same value used by the
  trusted auth edge that signs browser assertions for lower-level device-sync
  bridge routes.
- Set `DEVICE_SYNC_BACKFILL_DIAGNOSTIC_ENABLED=true` when admin
  device-sync diagnostics should be available outside localhost. Ops runtime
  maintenance separates the shared Junction account from the selected source's
  live status and Murph's latest data receipt. An operator can request one
  account-wide refresh and inspect the status read performed afterward, or use
  Check status for a provider-list read without a refresh. These narrow probes
  skip historical-data scans. Provider-declared errors and empty refresh results
  do not prove recovery, even inside a successful HTTP envelope. The client
  deadline outlives Junction's requested refresh wait; timeouts report an unknown
  outcome and never automatically replay the POST. Diagnostics do not rewrite
  source state or data freshness; normal reconciliation and ingestion own them.

## Browser auth contract

The lower-level assertion-backed device-sync bridge routes, such as
`POST /api/device-sync/agents/pair`, trust a front-end/auth proxy only when it
attaches:

- a base64url JSON assertion in `DEVICE_SYNC_TRUSTED_USER_ASSERTION_HEADER`
- an HMAC signature for that assertion in `DEVICE_SYNC_TRUSTED_USER_SIGNATURE_HEADER`

The signed assertion must include hosted user claims plus:

- `iat` and `exp` with a lifetime of at most 5 minutes
- a strong random `nonce`
- `aud`, `method`, `path`, and `origin` bindings for the current request

Each assertion nonce is consumed once so replayed assertions fail even if the
user tuple is unchanged.
The assertion uses integer-second `exp` claims and the shared 60-second skew
policy, so it remains admissible through the millisecond before
`(exp + 61) * 1000` and is first invalid exactly at that instant. New nonce
rows persist that first-invalid horizon, while request admission performs one
primary-key insert and treats only the exact nonce conflict as replay. The
bounded hourly nonce-retention owner deletes only rows whose stored
`expiresAt <= now - 61 seconds`; this retains legacy raw-`exp` rows through the
full acceptance window and deliberately retains new-format rows for an
additional 61 seconds.
There is no unauthenticated development-user fallback; local development must
exercise the same signed assertion contract.

## Secret hygiene and rotation

- Keep committed `.env.example` placeholder-only.
- For local hosted-web work, prefer Vercel-backed process injection via
  `cd apps/web && pnpm dev` instead of writing real secrets to repo-local env files.
- Treat leaked raw repo archives that included local hosted env files the same
  way as direct secret exposure.
- Rotate `HOSTED_DEVICE_ROUTING_INDEX_KEY` if the provider-account routing index
  key is exposed. Device-sync token plaintext is protected separately by the
  hosted `device` domain secure-box root.
- Durable hosted device-sync authority now lives on the web/device-sync side.
  Cloudflare consumes explicit execution-time snapshots and signed writebacks only; token rotation or
  revocation must follow the web-owned control-plane path instead of relying on
  worker-owned runtime state.

## Prisma

For synthetic local proof that must not read dotenv files, set
`MURPH_PRISMA_SKIP_ENV_FILES=1` and supply `DATABASE_URL` explicitly. This applies
to generation, validation, and migration commands; ordinary development still
loads the existing local env files.


The usage allowance owner creates a missing period idempotently, then reads its
fields with `SELECT … FOR UPDATE` in the same transaction. Period acquisition
uses two database statements, including when the period already exists. The
beneficiary-before-period lock order and all billing/settlement decisions remain
owned by the existing allowance transaction.

Generate the client and apply migrations with Prisma:

```bash
pnpm --dir apps/web prisma:generate
pnpm --dir apps/web prisma:validate
pnpm --dir apps/web prisma:migrate:deploy
pnpm --dir apps/web release:production:migrate
pnpm --dir apps/web release:production:contract-migrate
```

Merged `prisma/migrations/*/migration.sql` files are immutable. The Pull Request
Evidence workflow rejects edits, renames, and deletions of migration SQL already
on the PR base branch; add a new forward migration instead. There is no bypass.
It compares PR-authored changes from the merge base, so unrelated migrations
added by an advancing base do not count as deletions.

Use `prisma:validate` for focused schema verification. It checks the schema
without rewriting it. The hosted-Web Prisma config rejects `prisma format` by
default because Prisma formats the entire schema rather than one edited model.
For an intentional repository-wide schema layout change, opt in explicitly and
review that mechanical diff separately from the migration change:

```bash
MURPH_ALLOW_FULL_PRISMA_FORMAT=1 pnpm --dir apps/web exec prisma format
```

The checked-in Vercel build command runs the guarded production migration
wrapper before building. That wrapper generates the Prisma client because the
post-migration Linq sync needs it, then passes an explicit build-only handoff so
the following production build reuses that client instead of generating it a
second time. The handoff is accepted only for a main-branch Vercel production
deploy; ordinary and preview builds still generate Prisma themselves. The
generic `pnpm --dir apps/web build` script is intentionally non-mutating and
only generates artifacts plus validation output. The predeploy migration
wrapper first proves the app-session signing key and configured HTTPS public
origin can construct and parse a signed group-funding recovery URL. It then
uses `DIRECT_DATABASE_URL` when it is set, requires it in Vercel production,
rejects known pooled Postgres ports such as `6432` and `6543`, and
blocks destructive or incompatible Prisma migration SQL outside the frozen
historical migration set ending at
`20260707170000_drop_stale_linq_recency_columns`; keep
`DATABASE_URL` available for app runtime traffic. Vercel predeploy and GitHub
postdeploy may use separate dedicated PlanetScale login roles, but both login
roles must be able to assume the canonical `postgres` schema-owner role. Both
migration runners set that role at connection startup and verify that it owns
the Prisma migration ledger before executing DDL. If an unpinned migration
login creates objects under itself, reassign all of that login's objects to
`postgres` before retrying; do not grant per-table exceptions or introduce a
second schema owner. Because a successful
predeploy migration cannot roll back automatically if a later deploy step
fails, normal production Prisma migrations must stay backward compatible with
the currently deployed app and avoid old-code-breaking changes such as required
columns, validating `CHECK` constraints, drops, renames, `SET NOT NULL`, or
column type changes. Those changes need an
expand/backfill/switch/final-cleanup sequence: add the new nullable shape first,
backfill or dual-write as needed, switch application reads/writes in a later
deploy, then add validating constraints or clean up the old shape only after
the replacement deployment is live and the prior production function window
has drained.

After `prisma migrate deploy` succeeds, the same runner parses the checked-in
`prisma/schema.prisma` with Prisma DMMF and verifies all declared enums, enum
values, model tables, and stored columns in the `public` schema. Database names
from `@map` and `@@map` are authoritative; relation fields are not columns. Two
catalog-only queries return at most one row per declared enum/table and only
its expected values/columns, using one connection and ten-second statement
limits. Missing objects fail the build with an explicit list before client
regeneration or Linq sync, even if Prisma skipped an already-applied migration.
Extra objects, constraints/index names, defaults, and timestamp precision do
not fail this presence-only gate. It does not repair drift or undo migrations.
`@prisma/get-dmmf` is pinned to the installed Prisma version to read the full
schema DMMF without depending on a stale or pruned generated runtime client.
The four Prisma packages (`prisma`, `@prisma/client`, `@prisma/adapter-pg`, and
`@prisma/get-dmmf`) are pinned exactly to 7.9.1. `trustPolicy: no-downgrade`
refuses `prisma` 7.10.x because it has no trusted-publisher evidence
([prisma/orm#30850](https://github.com/prisma/orm/issues/30850)), and a range
would re-resolve to it. Do not add a trust exclusion. Prisma 7.10 also reports
a unique violation by index name rather than fields, so that upgrade must
update `isNonceUniqueViolation` to accept index names, including
`REINDEX CONCURRENTLY`'s `_ccnew` and `_ccold` names.

The Linq provider-health rollout follows the same boundary. Predeploy adds the
independent service/reputation columns and their per-dimension ordering
metadata, but does not rewrite legacy `hosted_linq_line.health_status` while an
old Web build can still use that column for provider blocks. After the
replacement build is live and the standard prior-function drain and alias
proofs pass, contract migration
`20260729183000_rebuild_linq_delivery_health_after_drain` first preserves any
final legacy provider update written during the rollout window, then
reconstructs that column from Murph-observed delivery evidence. Independent
`FLAGGED` and `CRITICAL` provider fields continue to block through the existing
egress policy. Successful application establishes the first production Web
revision containing this migration as the rollback floor: do not move the Web
alias to a pre-migration revision afterward. Incident recovery is a forward
redeploy of that revision or a later compatible Web revision. Cloudflare may
roll back independently because final provider authorization remains Web-owned.
`hosted-linq-provider-health-contract-migration-postgres.test.ts` executes the
exact SQL transition, while `production-migration-guard.test.ts` pins the
production-alias proof, drain, second alias proof, and migration-owner order.

### Direct game storage cutover

`20261102230000_game_seat_storage` is the explicitly approved exception to the
normal expand/contract sequence. Production has only a small pair-only dataset;
the owner accepts downtime and a direct conversion. The predeploy guard allows
only this migration id and its exact SHA-256. Any edit or copied migration loses
the exception. No old/new dual writer, fallback reader or later PK cleanup exists.

Deploy order: merge, run the normal predeploy migration wrapper, build the new
Web deployment, then promote it. One atomic SQL transaction locks the four game
tables, rejects legacy departures, an unproven words owner, or an unmappable
ticket party, converts invitations/ownership/tickets, replaces the roster PK
while preserving the entry FK, installs checks, and drops the old columns. A
failed conversion rolls back. Resolve the diagnosed data or migration failure
before retrying through the normal hosted migration owner; never guess an owner
or mark an unapplied migration successful.

The downtime window starts when that transaction commits and ends when the
schema-aware Web deployment is live and old invocations have drained. During
that interval old Web reads/writes can fail on removed columns or required new
fields: `/api/game/v1/home`, `/history`, `/games` and its per-game entry/change/
report/dev operations; `/invites/[token]` and acceptance/negotiation/report/block;
`/tickets/[id]/redeem`; `/blocks/[memberId]`; shared game-media authorization;
`/g/[token]`; game-dependent recap, tool and lifecycle operations; and
`/api/settings/privacy/delete` for every account, because its preparation always
queries game storage. These are paths under `/api/game/v1` unless shown otherwise. Profile,
push-route and upload-only handlers have no direct dropped-column dependency,
but callers may still encounter the affected game admission/read paths. No
fixed duration is promised: a failed build or promotion extends the outage until
a compatible forward deployment succeeds. Game-sponsored runtime access and
allowance fallback queries also fail on old Web. With a nonempty game allowlist,
shared access predicates include the dropped invitation column, so dependent
runtime admission and sweeps can fail even for otherwise unrelated members. Worker and released app contracts do
not change; group creation/admission remain disabled.

The committed migration immediately establishes the schema-aware Web as the
rollback floor. Disabling games does not make an old Web safe. No reverse
migration is shipped; restoring a pre-cutover database backup and matching Web
would discard later writes and requires separate operator authorization. Prefer
a compatible forward fix. Verify schema presence, a pair Home/game read, an
addressed invite, a ticket read, and bounded game error aggregates after promotion.
The real PostgreSQL migration test proves conversion, atomic refusal, entry FK
preservation and complete pair views. Mixed-version compatibility is intentionally
unsupported for this one accepted cutover.

The postdeploy runner retires the immutable one-off
`20261031190000_recover_missing_game_recap`, whose SQL references the removed
departure column. Existing lifecycle receipts remain; subsequent recap recovery
uses the existing Ops regeneration owner. It must not be replayed on the new schema.

### Hosted Ops post-quantum migration

Sign in with `scripts/ops-feedback login`, then run
`scripts/ops-hosted-crypto-migration --status`. The CLI uses that browser
session against the production Ops route. Vercel reads PostgreSQL and calls
KMS. The report includes the active environment, authority and recipient key
IDs and algorithms, counts grouped by domain and status, and readable-envelope
cutover blockers.

After dual-reader deployment and active key configuration, run the operations
in the order below. Finish each sweep before starting the next. Each request
scans up to 25 rows by default. Set `--limit` to a value from 1 through 50.

| Operation | Effect |
| --- | --- |
| `--resign-authority` | Verify and re-sign readable envelopes with the configured authority. |
| `--rotate-active-recipients` | Create a fresh active ingress or runtime generation when any configured recipient wrap is missing or stale. The previous generation becomes decrypt-only. |
| `--rewrap-kms-readable` | Rebuild recipient wraps in place for active and decrypt-only control and device roots, and for decrypt-only ingress roots. The root bytes, key ID, generation, status and KMS wrap survive. |
| `--rewrap-decrypt-only-runtime` | Ask the Worker to rewrap historical runtime roots with one P-256 automation wrap. Requires a decrypt-only source key, an active ML-KEM automation key, ML-DSA authority and callback keys, and no optional recipients. |

A single request prints one JSON page. Add `--drain` to follow the cursor
until `nextAfterId` is null or the page budget is reached. The default budget
is 200 pages and `--max-pages` accepts up to 1000. Resume a capped run with
`--after-id` and its last cursor. After conflicts or an interrupted request,
start another sweep from the beginning and read status again.

`readyForHardCut` requires ML-DSA-65 on every readable envelope and ML-KEM-768
on every readable non-KMS recipient wrap. The active authority and all configured
recipients must also use those algorithms. Malformed readable wrap metadata,
missing domain KMS wraps on control, device or ingress, and missing ML-KEM
automation wraps on ingress or runtime each block cutover. Check
`activeStaleAutomationWrapCount` separately. Historical runtime roots have
no Web KMS wrap. When `decryptOnlyRuntimeLegacyWrapCount`
is positive, retain the legacy runtime decrypt keys and compatible readers.

### Production-secret boundary for maintenance

Murph's production `DATABASE_URL` and `DIRECT_DATABASE_URL` are Vercel
Sensitive values. Their values are non-readable after creation, so
`vercel env run` is not a production database credential source even when the
variable names appear in `vercel env ls`.

Local agents and local commands must treat every production secret value and
protected production identity as unavailable. Maintenance-script `--help`
examples are local/test commands only; their caller must provide an approved
non-production `DATABASE_URL` directly.

If a maintenance task requires a production credential or protected identity,
stop before implementation or execution. Explain the exact operation, the
required secret class, and the safety gates that must remain intact, then
discuss the decision with the user. Do not invent a workflow or endpoint,
duplicate a secret, download a Vercel environment file, or begin the rollout
while waiting. Any user-authorized hosted or protected execution path is a
separate reviewed change.

The Linq weighted-capacity rollout requires both production database access and
hosted crypto authority, so it has no approved local execution path. Do not
start its backfill or rollout freeze from a local agent session. The eventual
user-authorized path must preserve the exact deployed-build proof, configured
`HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS` prior-function drain, second alias
proof, bounded dry-run/apply batches, and terminal readiness check.

The backfill decrypts only through the existing thread-delivery-route owner,
emits aggregate counts only, and updates rows with an optimistic authority
check. Do not run `--apply` before the final alias proof and prior-function
drain, do not treat a dry-run as readiness, and do not drop the legacy
physical `hosted_linq_line.active_member_limit` column in the same rollout.
Current application code and generated Prisma clients omit that retired field.
The separate contract cleanup `20260910180000_drop_linq_active_member_limit`
drops it only after the replacement rollback floor and old HTTP request,
applicable deployment-pinned Workflow, and operator CLI drain gates are met.
Keep that contract migration out of `main` until those gates hold: merge admits
its automatic postdeploy execution, and the automatic HTTP drain does not prove
old CLI or pinned-Workflow completion. The complete assignment and deployment
contract is in `docs/hosted-linq-db-home-lines-migration.md`.

New routed Linq and Telegram groups materialize their ordinary unnamed hosted
group and route-owner membership inside the canonical route transaction. The
structural write creates only the unnamed group and owner membership. It does
not add roster participants, create a join code, import a provider title, or
grant profile, health, or email sharing. Existing owner-authorized setup and
explicit join flows retain their sharing behavior. The ordinary owner
membership also satisfies existing current-participant gates for group actions
such as outbound calls and physical notes; those effects retain exact-message,
activation, usage, explicit-request, and final pre-provider checks.

The exact
`20260727040000_relax_hosted_usage_credit_detached_direct_proof` migration is a
narrow predeploy exception to that default. It replaces only the two existing
usage-credit detached-payer checks with a backward-compatible relaxation:
fulfilled direct payments may retain PaymentIntent and Charge lookup proof
without a Checkout Session, while payer-owned rows, other payerless terminal
states, and ciphertext clearing retain their existing requirements. Running it
before the application serves is necessary because the new application can
create that sessionless fulfilled shape. The migration guard permits only its
proved constraint drop/add operations and still rejects any additional
incompatible DDL.

The exact
`20260728030000_hosted_usage_referral_credit_entry_constraints` migration is a
second narrow predeploy exception. It atomically replaces only the two existing
credit-entry checks with the referral-aware amount and source branches. Its
first explicit transaction uses the repository's five-second lock bound and
adds both replacements `NOT VALID`, so the unavoidable `ACCESS EXCLUSIVE`
metadata lock performs no retained-row scan and rejects new invalid writes as
soon as it commits. A second transaction validates retained rows under the less
disruptive PostgreSQL validation lock, which permits ordinary ledger reads and
writes. The migration guard permits only those proved constraint drop/add
operations. The former combined contract migration is superseded; post-drain
contract migration
`20260728031000_resynchronize_hosted_usage_credit_purchase_grants` now performs
only the idempotent purchase-projection resynchronization.

The `20261022220000_game_v1` predeploy exception admits only the exact reviewed
length (1–365) and entry-kind constraint widenings. Both replacements use
`NOT VALID` in the metadata transaction and validate in a separate transaction;
the nullable `game_entry.payload_encrypted` and `blur_hash` columns permit old inserts. The blur
preview stays separate so locked entries never require opening the sealed payload. Deploy
the compatible hosted game reader and converge warm runtimes before enabling
new prize/dare or long-game writers. Artifact payload writes follow separately.

The `20261021180000_game_heart_rate_entry` predeploy exception only widens the
existing game-entry kind check with `heart_rate`. It preserves photo/excuse
writes and attempt limits. The five-second lock bound and atomic `NOT VALID`
replacement avoid a retained-row scan under the metadata lock; validation runs
in a second transaction. Deploy this expansion and compatible graph readers
before enabling native graph submissions.

Production `DATABASE_URL` must use PlanetScale's transaction-mode PgBouncer
endpoint (normally port `6432`); `DIRECT_DATABASE_URL` remains the direct
Postgres endpoint for migrations and other session-scoped administration. The
hosted web Prisma module creates one `pg.Pool` per module runtime, immediately
registers it with Vercel Fluid Compute, and passes that same pool to
`PrismaPg`. The adapter owns external-pool disposal so `$disconnect()` retains
its existing cleanup contract. Keep session-persistent setup such as connection
`SET` hooks out of this path because transaction pooling can move consecutive
transactions between backend connections. The default pool limit is 15 clients
per module runtime, with five seconds each for connection acquisition and idle
retirement. Vercel's pool attachment extends the active invocation through that
idle window, so keep it short and tune it only from measured invocation, pool,
and database pressure. Connection failure logs expose only fixed
operation/source labels, retry attempt and disposition, the configured pool
limit, and numeric pre-attempt and post-failure pool counts.

That module permits one jittered retry when replay cannot duplicate an effect.
A `pool_checkout_timeout` means the statement never reached Postgres. A
`connection_establishment_timeout` means the driver failed while opening the
physical connection. A `transaction_start_timeout` is Prisma's `P2028` raised
before it invokes the transaction callback. The timed-out start can still
complete later; Prisma then rolls it back. A release inside a transaction closes
the connection and logs `transaction_left_open`, which counts connections that
would otherwise have hidden later writes. Closed connections, including pg's
plain `Connection terminated unexpectedly` error, also permit one retry for
standalone model reads or interactive transaction setup before callback entry. The model-read allowlist
excludes raw SQL, which may have effects even through a query API. The existing
public transaction wrapper carries an async scope so reads inside interactive or
batch transactions do not independently retry a closed connection or escape
their transaction's failure boundary. Batch transactions and potentially
dispatched writes do not replay disconnects.

When the local pool is already full or has waiters, failures return immediately
as backpressure instead of re-entering the same queue. The wrapper tracks
callback entry and never replays an interactive transaction that may have run,
including a failure during commit. TLS faults, unreachable hosts, and unrelated
errors remain terminal. Diagnostics use the existing bounded error traversal
and fixed category labels without recording error messages or connection fields.

Pool pressure is reported before it becomes a failure. `Hosted web database pool
pressure.` logs the same total, idle, and waiting counts when the pool is full
at an actual pool checkout before the prospective first waiter queues, or
whenever later callers are already waiting with no idle connection. Statements
using an acquired transaction connection do not request another checkout and
therefore do not emit pressure warnings merely because the pool is full. Sampling
is rate limited to once per ten seconds per pool; a pool with idle capacity logs
nothing. `Hosted web database slow transaction
acquisition.` measures only the wait before an interactive callback begins,
while `Hosted web database slow transaction callback.` measures callback wall
time and reports the effective transaction timeout without claiming the
connection remained held for the full callback. Batch-array transactions use
`Hosted web database slow batch
transaction.` for total wall time because Prisma does not expose a callback
boundary there. Each emits only safe operation, timeout, outcome, and duration
fields at five seconds or more.

`Hosted web database pool configured.` records the effective limit once per
module runtime and whether it was `configured` or inherited as the `default`.
That limit is per module runtime, not a global cap, so the real ceiling is this
number multiplied by the live Fluid instance count. Leaving
`DATABASE_POOL_MAX` unset deliberately keeps the inherited default visible
without silently changing capacity. Use the pressure, acquisition, and callback
measurements to re-baseline representative ingress, runtime-log, device-sync,
signup, and Stripe workloads before choosing an explicit per-instance value.
The same line carries `processUptimeMs` at that first database use, which
separates a freshly booted Fluid instance from a long-lived one. The Linq
webhook's `hosted-onboarding.route.linq-webhook` timing adds `processUptimeMs`,
`routeModuleAgeMs`, and `routeModuleRequestOrdinal` at route start. Compare them
with Vercel's function start to attribute time spent before the handler, which
`webhook_received_at` cannot see, to process boot, lazy route loading, or the
platform.

Next on Vercel loads a route's whole static import graph on that route's first
request in each process, and most inbound Linq messages are such a first
request. Keep other providers' handlers and optional SDKs off the Linq webhook
graph: the Stripe webhook handler and the group tool are separate modules, and
the Workflow client SDK (`workflow/api`) loads only when a workflow is started
or resumed. `hosted-onboarding-linq-webhook-graph-boundary.test.ts` guards these
edges.

The generated Prisma client uses the supported `small` query compiler to reduce
fresh-instance loading and first-query initialization. This is a build choice,
not a database migration; query contracts, pool ownership, retries and transaction
limits remain the same. Compare both cold and warm queries when changing it.
Local startup measurements do not establish an end-to-end production deadline.

Destructive contract cleanup belongs under
`apps/web/prisma/contract-migrations` and runs through the
`Hosted Web Contract Migrations` GitHub workflow after Vercel reports a
successful production deployment. That workflow only accepts Vercel-originated
completed production deployment statuses. It checks the event SHA against
`origin/main` before starting the production job. A newer main commit skips
the older event. Missing revisions and commits outside main history fail the
check. The production job checks out the exact deployed commit and requires it
to be serving the configured production base domain. It then enumerates and
proves every production custom domain against the event's
exact deployment id, waits
`HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS` seconds for prior production
function executions to drain, then repeats the current-commit and complete
domain-set proof before exposing the database secret. It rechecks main after
the final Vercel proof immediately before invoking SQL. It can also be manually
dispatched with `deployed_sha` and `deployment_url` set to the current exact
Vercel production deployment; the same drain and exact-domain proof apply before
SQL runs.
It requires
`HOSTED_WEB_VERCEL_TOKEN`, `HOSTED_WEB_VERCEL_PROJECT_ID`,
`HOSTED_WEB_PRODUCTION_BASE_URL`, and `HOSTED_WEB_DIRECT_DATABASE_URL` in
GitHub Actions; `HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS` defaults to
`300` and is capped at `600` unless the workflow timeout is raised. The workflow
does not use GitHub Actions concurrency for this lane; the final alias check
rejects stale runs, and the contract migration advisory lock serializes exact
deployment retries before the migration ledger is evaluated. After those gates, it calls
`pnpm --dir apps/web release:production:contract-migrate` with explicit opt-in.
The public workflow is verification-only: it does not assign aliases, promote a
deployment, or roll production back.
Because the workflow checks out and executes the deployed revision, the first
production Web deployment containing
`scripts/verify-vercel-production-deployment.ts` is the postdeploy verification
rollback floor. A manual retry against an older pre-floor deployment fails
closed on the missing verifier before database authority or contract SQL is
available. Incident recovery may still route traffic to an older deployment,
but the protected postdeploy lane becomes operable again only after rolling
forward to that floor or a newer revision; do not use an older workflow revision
to bypass the complete-domain proof.
The shared production migration URL resolver strips Prisma-style
`sslcert=system`, `sslkey=system`, and `sslrootcert=system` markers before
handing Postgres URLs to raw `pg` clients, while preserving real SSL file paths.
The historical
`20260720233000_hosted_group_usage_funding_invariants` contract migration is
retained for audit history but omitted by the runner because the later
`20260727040000_relax_hosted_usage_credit_detached_direct_proof` Prisma
migration now owns both constraints on fresh and upgraded databases. It must
not run after promotion or it would tighten fulfilled direct payments back to
requiring a Checkout Session.
The merged
`20260715120000_delete_orphaned_linq_invite_deliveries` Prisma migration is an
unchanged historical first pass because production may already have recorded
it. The
`20260715150000_delete_orphaned_linq_invite_deliveries_after_drain` contract
migration repeats the same narrow orphan predicate after promotion and the
prior-function drain; that post-drain pass is the final historical-cleanup
authority.
The permanent Linq invite-delivery data-producer rollback floor is
`e67aedb61fd021f50cadae147b92006fef43b97e`, the merge of PR #668 and the
first `main` commit with both the live account-deletion cleanup and the delayed
invite-dispatch fence. Freeze deploys and rollbacks before promoting the
cleanup deployment, then record that deployed commit, this floor SHA, both
production-alias proofs, the elapsed drain, and the contract-migration outcome
before ending the freeze. After the contract migration is recorded, do not
roll Vercel below this floor. Rerunning the existing workflow is not a repair
for rows recreated by a below-floor rollback because the recorded migration ID
and checksum make its SQL skip. A below-floor emergency rollback therefore
requires a roll-forward, a fresh promotion-and-drain proof, and either a new
timestamped cleanup migration or explicit operator SQL before the deletion
guarantee is restored.
Rollback floor: after contract cleanup drops an old schema shape, the oldest
safe Vercel rollback target is the first deployed commit that no longer reads or
writes that dropped shape. Rolling back below that floor requires restoring or
re-expanding the database shape first, or deploying a forward fix. Cloudflare
`container_rollout=immediate` is not applicable to this Vercel-only lane; the
bounded Vercel drain wait plus final alias check owns the old-function window.
The group-join confirmation expansion migrations install two temporary
legacy-facing triggers: one stamps eligibility on new join-code member rows
inserted by warm old functions, and one clears Linq participant authority when
those functions clear a home chat. The membership expansion also adds the
nullable join-origin field used to keep web and group-chat-reaction copy stable
across retries. Rows written by warm old functions leave that field null and
use the neutral confirmation. The
`20260711230000_drop_group_join_compatibility_bridges` contract migration
removes both only after the consumer-capable production deployment is live and
the guarded prior-function drain and alias proof have completed.
The first assistant-personality causal release adds nullable causal-sequence
state, a nullable `assistant_input_lookup_key` projection on conversation
mailbox rows, and nullable Humor, Push, and Detail projection watermarks. Deploy
the compatible Cloudflare/runtime consumer before the Web producer. Web writes
a server-keyed blind lookup derived from the existing deterministic input id for
new conversation messages, never the raw id, and hard-rejects callbacks that
cannot resolve the callback member plus a derived candidate key to one live
conversation-lane `conversation.message` row. There is no numeric sequence
fallback and no mailbox wire, `sourceRef`, or event-id change. The automatic
post-deploy contract lane waits for old functions, applies the causal-sequence
constraint only when no unconsumed sequence-less preference row remains, and
then seeds all three personality watermarks to the member's current causal
barrier. The seed intentionally includes null projection values because pre-fix
Web values may differ from canonical vault values and cannot be backfilled
safely. Web emits sparse causal writes and exposes personality controls
unconditionally. The first compatible FIFO runtime and this Web hard cut are
permanent rollback floors; a rollback below either requires a separately proved
migration or a forward fix. The hard-cut build rejects the retired direct-vault
causal-sequence action after old Vercel functions drain. Keep Web at this floor
during any runner rollback.
The `2026062100_hosted_computer_single_member_profile` migration is an explicit
greenfield computer-use hard cut: deploy it only as part of a coordinated
hosted web plus Worker cutover with hosted computer-use traffic paused during
the skew window.

### Hosted phone-call private-content migration

Phone-call briefs and results use only the member-bound encrypted fields.
Every call requires a non-null, nonempty brief ciphertext; a null encrypted
result means analysis is not yet available. Secure-box readers validate the
ciphertext and its member/table/row/field/scope binding and fail closed on
invalid content. Live Retell consultation retains its 10-second deadline across
token exchange and KMS and honors an earlier caller abort. Consultation does not
retry provider calls.

This is the reader-removal stage, following the separately reviewed deletion
capability in PR #3185. Before this reader-removal PR can merge or deploy, the
hosted execution owner must deploy that capability, complete the authorized
legacy-record deletion, and verify the result. The capability's bounded
selector does not cover every possible legacy row: final verification must
show no remaining plaintext anywhere in the phone table and no missing or
empty brief ciphertext. Record only aggregate outcomes and deployment/drain
evidence, never identifiers, call content, ciphertext, or provider error bodies.
There is no approved local execution path against production. The execution
owner uses the reviewed hosted path; this code change does not perform the
deletion or a deployment.

The validated predeploy migration
`20260910210000_require_hosted_phone_call_encrypted_private_content`
enforces that prerequisite against existing rows and future writes.
`hosted_phone_call_plaintext_empty` accepts only SQL NULL or JSON `null` in
`brief_json` and `result_json`. `brief_encrypted` becomes NOT NULL and
`hosted_phone_call_brief_ciphertext_present` rejects an empty ciphertext.
Any retained plaintext or missing/empty brief ciphertext fails the migration.
It does not delete, encrypt, or rewrite call content. Presence checks do not
replace secure-box authentication when the content is read.

This stage removes the plaintext fields from the Prisma model, plaintext
readers, the backfill script/library, and the temporary Ops deletion route and
service. The physical JSON columns remain for older deployed code throughout
the reader rollout. Current writes store encrypted content only. Result
notification append retains the member-first lock and call-row existence
check, so a late callback cannot append work for a deleted call.

Keep the separate column-DROP contract PR unmerged until the encrypted-only
reader build is deployed and all older phone-capable function instances and
deployment-pinned phone-call Workflows have drained. Prove the exact production
deployment before and after that drain; include older start, result, and
notification/reconciliation executions. The standard 300-second function
interval alone cannot prove that deployment-pinned Workflows are finished.
The automatic postdeploy contract executor's opt-in does not hold a particular
migration: keep DROP SQL out of the reader release and hold its separate PR
until the execution owner records the complete drain. Then use the existing
reviewed contract-migration workflow for the later column removal.

Preserve the encrypted-only writer rollback floor during this rollout. Once
the columns are dropped, the encrypted-only reader build becomes the schema
compatibility floor; use a compatible deployment or forward fix.

### Held phone-call plaintext column removal

The contract migration
`20260910220000_drop_hosted_phone_call_plaintext` is the final stage of phone
private-content retirement. **Hold this PR's merge until the earlier deletion
capability has removed the authorized legacy records, the plaintext-empty
predeploy guard has passed, and the encrypted-only reader deployment is live.**
The contract workflow runs automatically on production deployment and supplies
its own opt-in flag; that flag does not keep merged SQL from executing.

Before merging the final contract PR, the execution owner must prove the exact
production alias remains on the encrypted-only reader revision and prove that
every older phone-call function invocation and deployment-pinned phone Workflow
has finished. Keep new calls on the encrypted-only reader revision. A generic
function-lifetime delay is insufficient for durable Workflows, which may retain
their original deployment. Neither this SQL nor the deployment workflow can
infer that drain from phone-row age or terminal status.

The SQL requires the applied
`20260910210000_require_hosted_phone_call_encrypted_private_content` Prisma
migration, locks the phone table, and refuses to drop either legacy column while
either JSON value is other than SQL NULL or JSON `null`. It then removes only
`brief_json` and `result_json`; encrypted content, call metadata, usage, and billing remain
intact. The existing contract owner supplies lock and statement deadlines and
records the migration checksum. This guard protects stored content; it does not
replace the old-reader and Workflow drain proof.

After execution, verify the contract ledger entry, absence of both legacy
columns, and a current encrypted call read. The encrypted-only reader revision
becomes the schema rollback floor: older Prisma clients still selecting either
column are incompatible. A rollback to them requires a separately reviewed
schema restoration and compatible deployment. No production deployment,
database mutation, secret access, or rollback is part of preparing this PR.

## Clinical outcome count cleanup

Clinical retrieval uses `outcome_counts_json` as its persisted count owner.
Connection responses derive imported and review counts from `createdCount` and
`reviewDecisionCount`; the public response shape is unchanged. The predeploy
`20261111000000_normalize_clinical_retrieval_phase` migration maps the retired
`importing` status to `retrieving`, already understood by prior Web versions.
No current producer writes `importing`.

The original control-plane change (`d01e2d7828`) introduced both scalar columns
and the receipt together; its outcome update writes all three atomically. The
later needs-reauth receipt writer (`e84ae74020`) does the same. The intervening
`861896d182` change only adjusts the connection read projection. No historical
scalar-only writer needs a backfill. Workflow/step dependency tracing at those
three revisions and the cleanup base finds no clinical retrieval row reader:
these calls run through current-deployment HTTP routes, not deployment-pinned
Workflow steps.

`20261111000100_drop_clinical_outcome_counter_copies` removes the redundant
`imported_count` and `review_count` columns through the existing postdeploy
contract lane. Deploy the receipt-derived reader/writer, prove every production
alias serves it, and complete the lane's prior-function drain before contraction.
Old in-flight functions may finish their duplicate writes before that drain.
An old in-flight scalar reader can briefly show stale counts for an outcome
written by the new version; the persisted receipt and new reader stay correct.
The receipt-derived Web revision is the rollback floor once the columns are
dropped. Restored databases must run the same predeploy and contract migrations;
the receipt survives both. Verify complete and needs-reauth outcomes still show
their saved counts and confirm both columns are absent after contraction.

## Workflow SDK v5

Web uses `workflow@5.5.0`, including Core and Vercel World 5.5.0, Next
5.1.0, World 5.2.0 and Local World 5.3.0. Keep the Zod 4.6.7 security
override. Web also declares Zod 4.6.7 explicitly so removing the old SDK tree
does not downgrade unrelated optional peers to Zod 3. The schema regression
test resolves Zod from the installed World
and accepts unfinished runs with omitted terminal fields.

New runs stay on the default spec; spec 9 (`WORKFLOW_SPEC_VERSION=9`) is
opt-in and needs every deployment that shares the World upgraded first. Since
Local World 5.3, each process writes a fresh `queue-auth-key` (and a
`.gitignore`) into the local data directory in the background and refuses
deliveries without it. A test World with a mocked queue should pass
`queueAuthKey: "read"` so that write cannot race its cleanup.

The Next wrapper uses v5 defaults; `workflows.lazyDiscovery` was removed.
The generated flow route now handles steps as well as orchestration; there
is no separate step route. `WORKFLOW_TARGET_WORLD` still selects the world
at runtime in this release. The preliminary migration guide's claim about
static world injection was reverted in the published implementation.

Local dev and hosted-local builds default to `<distDir>/workflow-data-v5`.
Old local logs stay untouched: v4 event IDs are incompatible with v5 replay.
If `WORKFLOW_LOCAL_DATA_DIR` is explicitly configured, select a fresh directory
for v5; the override remains authoritative. Tests use disposable local worlds.

Vercel keeps existing runs on their originating deployment, including sleeps,
hook waits and retries. Normal starts here do not request `deploymentId: "latest"`.
A v5 deployment therefore does not replay v4 event logs. It can still read an
old run's metadata when resuming its hook. The installed SDK preserves that
run's protocol version and sends its wake to the original deployment; the
compatibility test verifies those boundaries with synthetic v4 metadata.
This is client-contract proof, not a live Vercel cross-deployment test.

Deploying v5 does not repair runs pinned to a broken v4 deployment. Retain
old deployments while their runs remain active; recovery of already-failed
runs is a separate operator decision. No Worker or database migration is
required by this SDK upgrade. Rollback cannot migrate v5 runs into v4, and
must not restore the known-broken SDK/Zod combination for new starts.

Phone reconciliation retains its registration-before-acknowledgement,
deterministic hook token, 120-attempt active window, reusable dormant hook
and durable rechecks. Stripe and Linq retain their existing start/replay
owners. V5 adds a 25,000-event per-run ceiling, so an exceptionally long-lived
or repeatedly signaled phone run is finite at the SDK layer; this upgrade
does not redesign that recovery policy. Tracing defaults to linked invocation
traces; correlate by `workflow.run.id`. No repository dashboards depend on
the previous single-trace shape.

Upstream references:
- [v5 migration notes](https://github.com/vercel/workflow/blob/main/docs/content/docs/v5/whats-new.mdx)
- [deployment versioning](https://github.com/vercel/workflow/blob/main/docs/content/docs/v5/foundations/versioning.mdx)
- [Workflow changelog](https://github.com/vercel/workflow/blob/main/packages/workflow/CHANGELOG.md)
- [Core changelog](https://github.com/vercel/workflow/blob/main/packages/core/CHANGELOG.md)
- [Next changelog](https://github.com/vercel/workflow/blob/main/packages/next/CHANGELOG.md)
- [Vercel World changelog](https://github.com/vercel/workflow/blob/main/packages/world-vercel/CHANGELOG.md)

### Tool backend and Workflow heartbeat email alerts

The authenticated five-minute runtime latency cron also runs tool-failure and
Workflow-heartbeat monitors through the existing operational incident email
owner. Both use `HOSTED_LINQ_ALERT_EMAILS`, `HOSTED_LINQ_ALERT_EMAIL_FROM`,
`RESEND_API_KEY`, and `HOSTED_RUNTIME_LATENCY_ALERT_TIME_ZONE`; an unconfigured
monitor does no work. Notifications bypass quiet hours so short failure windows
do not age out overnight. Existing send leases, retries and idempotency apply;
continuing incidents remind after six hours plus up to ten minutes of jitter.
Recovery clears incident state without sending a recovery email.

Tool failures have separate phone and backend incident identities. In a trailing
hour, any `create-phone-call` dynamic-tool error or direct-member failed phone
row without a provider call ID alerts. Group-container rows are excluded from
the phone-row fallback; it uses the indexed `updated_at` as the available failure
observation time. An issue and a phone row can describe the same attempt, so the
email labels observation counts rather than unique calls. Other tools alert at
four backend failures per operation per hour. Handler exceptions, unavailable
backends, authority rejection and malformed backend results count. Only shared
`diagnosticRole: classification` rows of kind `tool_error` or `timeout` count;
completion-role and unclassified legacy tool rows do not. Generic tools keep
their registered operation; specialized group-tool actions share `group-tool`
and workout editor failures share `workout-card-editor`. Reported
failures also count when their finite category is `unavailable`, `timeout`,
`rate_limited`, or service HTTP `authority_rejected`. Schema rejections,
validation-stage failures and routine invalid-input/not-found/conflict results
do not. Deliberate `limit_reached` refusals do not either, including a
connected-app read the web tier rejects as larger than the model can read
(`CONNECTED_APPS_RESULT_TOO_LARGE`); the model is told to narrow that read.
Purely reported `unknown` results remain excluded. Unknown operations
share a redacted `other_tool` bucket. SQL permits only
registered operation labels, finite error categories and 40-character hex release
SHAs; no member identifiers, summaries, private JSON or phone content leave SQL.

Tool health uses one SQL statement with three independently capped samples of
1,000 matching observations, using existing issue-kind/occurrence and
phone-status/update indexes. Saturation alerts rather than returning healthy;
counts then represent lower bounds. At most 3,000 aggregate groups return and
40 appear in email, with an omission count. Pre-send health rechecks and the two
serial incident evaluations require at most nine primary-database round trips
(including at most three health queries), one concurrent query and two sequential
email requests. No member-level fanout, decryption or transaction is added.

The heartbeat is one pure Workflow step returning `heartbeat-ok`. Its cron owner
persists intent before `workflow/api.start`, then polls `getRun().status` and
`completedAt`; the step does not write the database or send email. A fixed
`HostedLinqAlert` row (`hosted-workflow-heartbeat-state:v1`) holds versioned state:
first/latest start intent, last verified completion, current run ID and finite
status. A separate row holds the incident, so send transitions cannot erase the
completion clock. No new table or migration is required. Compare-and-set claims
prevent overlapping cron invocations from starting twice. Successful/terminal
probes can restart after 15 minutes; pending probes stay tracked until 30 minutes.
At 30 minutes since the last completion (or first intent when none completed),
the cron alerts and can replace the stale probe. Start errors, SDK read errors,
process loss and replacement starts never reset that deadline. A healthy new
completion recovers the incident, even with zero product traffic.

SDK start and metadata waits each have a ten-second local deadline. The SDK has
no cancellation parameter here; a late start can leave a harmless untracked
probe, but its late result cannot overwrite newer state. These are bounded
observations, not cancellation or repair of product Workflows. At most ten
primary-database round trips, one concurrent query, two sequential SDK operations
(and one additional completion-metadata read), and one email request occur per
heartbeat tick. External work never holds a database transaction. The two new
monitors add at most two concurrent primary queries to the existing cron.

The heartbeat targets the deployment starting it. Build proof expects four
Workflows, including `hostedOperationalHeartbeatWorkflow`, and its `heartbeatStep`.
Run the existing local Workflow test for real step/flow execution; set
`MURPH_TEST_WORKFLOW_BUILD_MANIFEST=apps/web/.next-smoke/diagnostics/workflows-manifest.json`
when running `next-config-workflow.test.ts` after a Vercel-target hosted-local
build. Rollout needs only Web; older Web does not use these new fixed state IDs.
Rollback stops probes and monitoring but has no product-state or schema effects.
Post-deploy checks are a completed probe and healthy incident status after one
cron interval. A dead cron, email provider or primary database is outside this
in-process monitor's detection boundary and needs external monitoring.

## Production build memory guard

The hosted web production build must keep fitting Vercel's Standard build
machine: 4 vCPUs, 8 GB RAM, and 32 GB disk. The CI guard currently observes the
production `next build` in a root-level cgroup-v2 child for accounting only. It
does not write `memory.max`, `memory.swap.max`, or `memory.oom.group`.

The Vercel entrypoint runs the initial Web typecheck with one checker through
`MURPH_TSC_WEB_CHECKERS=1`. Automatic checker parallelism exhausted the Standard
build machine before the Next build began; the limit retains the full check.

The final Next compilation also sets `GOMEMLIMIT=1GiB` for Workflow's Go-based
esbuild services, which can remain resident in both the Next parent and its
Webpack worker. Node's V8 heap limits do not cover these services. This is a
[Go GC soft target](https://go.dev/doc/gc-guide#Memory_limit), not a process RSS
or container limit. Keep it on the Next compilation command: applying the same
target to the whole package build would also constrain the much larger native
TypeScript source check. Route type generation and the separate TypeScript
contract check retain their existing environment; the contract check now uses
the root native compiler and runs outside V8.

The production runner first performs route type generation and an explicit
native generated-contract TypeScript check through the root `web` lane. It marks
only that prepared check complete before starting Webpack. The Next CLI parent
uses a 1 GiB old-space limit and the isolated Webpack worker uses 3 GiB. The runner sets the
parent limit at Node startup and supplies the worker limit through `NODE_OPTIONS`
before loading the Next CLI. Next 16.5 propagates command-line flags
to its workers, where they take precedence over environment options. The
worker exits and releases compiler memory before static-generation workers
start. The runner preserves unrelated inherited Node options while replacing
inherited old-space flags. TypeScript, Webpack compilation, and static
generation are sequential, so their heap limits do not compose. The same
runner is used by the Vercel package build and the CI memory-observation lane.
Forced-cold Standard previews remain the direct acceptance evidence, and a
Next upgrade must revalidate the parent/worker heap boundary.

The worker boundary is required by measured composed memory, not by the duration
of an individual route. A cold single-process GitHub build reached 9.11 GB
immediately before static generation and 11.18 GB when export workers started,
including 8.06 GB of anonymous memory. Vercel Standard provides 8 GB total and
the repository reserves 0.8 GB for host overhead, so reducing only page
concurrency cannot make that single-process shape fit the 7.2 GB build budget.
The isolated worker preserves the ordinary `next build` output while removing
compiler residency from the static-generation peak.

Next's static-generation export loop defaults to eight concurrent pages in each
of the two configured export workers, allowing up to sixteen page renders at
once. Hosted Web derives `staticGenerationMaxConcurrency` from the existing
two-CPU production build constant, capping each worker at two concurrent pages
and the composed build at four. This keeps page-render fanout explicit without
skipping any static output; exact-head Vercel builds remain the duration and
capacity proof.

Production builds use Next 16.3's supported Webpack fallback. The production
runner passes `--webpack`, and the config enables `webpackBuildWorker` and
`webpackMemoryOptimizations`. The Workflow integration contributes custom
Webpack configuration, which disables Next's automatic worker selection, so
the worker must be enabled explicitly. Three consecutive forced-cold Webpack
previews, a later integration preview, and the final corrected head previously
completed on the Standard builder with this worker boundary. The later
single-process simplification is no longer acceptable: an exact-head cgroup
trace measured 11.18 GB at static generation, and production reproduced the
same intermittent 70-page stall. The hosted local-development wrapper remains
on Turbopack and rejects an explicit Webpack flag.

The Next config disables Webpack's production cache. The runner already
required every production compile to start cold, so a generated Webpack cache
could never produce a later hit; one measured cold build nevertheless wrote 2.74 GB beneath
`.next/cache/webpack` and peaked at 5.52 GB RSS before two adjacent Standard
deployments were OOM-killed during compilation. Removing that dead artifact
eliminates its serialization and page-cache pressure without changing compiler
inputs or output. The paired production-faithful build left the Webpack cache
absent, lowered peak RSS from 5.52 GB to 3.96 GB, and shortened compilation
from 144 seconds to 117 seconds. Development caching remains available.

The production runner also owns a versioned cache epoch inside `.next/cache`.
When that stamp is absent or differs, it removes the incompatible cache before
compilation and writes the epoch only after Next succeeds. The disabled-cache
epoch clears restored caches from the preceding policy once; compatible later
builds retain non-Webpack cache subtrees such as SWC. Warm restored Webpack
caches on Vercel's 8 GB Standard builder were the trigger for the August 2026
steady-state OOM kills and silent compile hangs, and writing the unused cold
cache later consumed the remaining capacity margin.

Vercel owns cancellation and build deadlines. The production package script
therefore runs directly instead of passing through the local
shared-host verification slot or adding a second watchdog and process-group
reaper. Bump the epoch only when a proven compiler/cache transition requires
another full invalidation.

Next 16.3 no longer exposes `experimental.turbopackMemoryLimit`. Its replacement,
`experimental.turbopackMemoryEviction`, is documented for development sessions
with the Turbopack filesystem cache. Production filesystem caching is disabled
while that new state owner is evaluated, so memory eviction remains omitted.

A 2 GiB parent-old-space candidate passed one forced-cold Standard preview but
the next identical build was still killed by the 8 GB container OOM boundary.
Single global limits of 1 GiB and 1.5 GiB completed compilation but
deterministically exhausted V8 old space in Next's generated-contract
TypeScript validation. A split with 1 GiB for the parent and 2 GiB for that
worker failed at the same boundary; the 1 GiB / 3 GiB split completed the full
local build. Either a V8 heap failure or a container OOM invalidates it rather
than justifying weaker checks.

The first forced-cold Standard preview with that split still exhausted the
container during Turbopack compilation. Compile-graph profiling found the
underlying multiplier: the top-level `/design` catalog was a Client Component
only to manage its `tab` query parameter, so every catalog study and its
transitive server imports entered one browser compilation graph. The route now
parses the query on the server and uses URL-backed tab links. Client components
reachable from catalog studies also use narrow client-safe public imports
instead of server-heavy barrels, while the three synthetic studies that pass
callback props declare their own local client boundaries. With the same heap
split, a cold local Turbopack build then compiled in 57 seconds instead of
roughly 4.4 minutes and completed all 229 static pages. Exact-head forced-cold
Standard previews remain the external acceptance proof. The next exact-head
preview nevertheless OOM-killed Turbopack, so the catalog correction is kept
for its proven boundary and graph improvement but is not claimed as sufficient
capacity relief.

The memory-optimized Webpack path compiled the complete application within the
local heap policy and exposed stricter route-contract issues: a browser-vault
parser re-export through a server-heavy cursor, an extra helper export from a
page module, optional page props, and one synchronous route-param compatibility
union. Those corrections remain in place. Three consecutive forced-cold
Webpack previews, a later integration preview, and the final corrected head all
completed on the Standard builder without an OOM.

Next 16.3 Turbopack was later restored after forced-cold previews completed in
about four minutes, but that bounded proof did not disprove the already observed
intermittent memory failure. On 2026-08-14, two production builds remained in
Turbopack compilation until Vercel's build-duration ceiling and another exited
137 during compilation with Vercel's explicit container-OOM report. Production
therefore uses the repeatedly proven Webpack path again. The first restored
preview inherited the old Vercel build cache and remained in Webpack compilation
for more than 15 minutes, despite the same Next 16.3 Webpack lane previously
compiling in 2.6 to 3.2 minutes. That evidence owns the cache epoch above. A
future Turbopack production cutover must prove repeated cold builds over a
representative change window, not only isolated preview successes.

The default advisory budget is 7,200,000,000 cgroup-accounted bytes: the 8 GB
machine model minus a 0.8 GB reserve for OS/container overhead outside the build
cgroup at the ceiling. The legacy-named
`MURPH_HOSTED_WEB_BUILD_MEMORY_CAP_BYTES` override is still validated as this
advisory budget: strictly greater than the 6,000,000,000-byte
known-false-positive cgroup floor and less than or equal to 7,200,000,000 bytes.

PR #349 is historical RSS context only. It calibrated this repo's local
single-process peak-RSS measurement method against the Vercel failure mode:

```bash
/usr/bin/time -l env NEXT_TELEMETRY_DISABLED=1 VERCEL=1 VERCEL_ENV=preview pnpm --dir apps/web build
```

That calibration found 5.34 GB peak RSS passing and 6.18 GB peak RSS failing
with exit 137 on the 8 GB Vercel builder. Those numbers are RSS units and are
not comparable to cgroup `memory.current`, which includes anonymous memory
across all build workers plus page cache. A fully working Linux CI run on
2026-07-06 proved the mismatch: a 6,000,000,000-byte cgroup cap OOM-killed a
build that the real 8 GB Vercel Standard machine accepts.

Linux CI defaults to wrapping the shared production Next-build script with
`apps/web/scripts/build-memory-guard.sh`. Privileged operations are limited
to creating/removing that measured cgroup and moving the build process into it;
the build itself still runs as the invoking user with its normal environment,
working directory, and stdio.

Enforcement remains deferred because live CI on 2026-07-07 showed the cold-build
multi-process anonymous-memory ramp was unchanged by the ignored Turbopack option:
with `turbopackMemoryLimit=3GiB`, anon climbed about 2.9 GB at 12 seconds, 5.5
GB at 27 seconds, and 6.9 GB at 42 seconds before an OOM-group kill, matching
the prior 4 GiB-configured run. Any hard cgroup limit that leaves a meaningful reserve on
the 8 GB machine would false-fail that historical cold build. The later
compile-graph correction addresses the active Standard-build candidate, but
the guard must remain observe-only until exact-head CI accounting supports a
safe enforced budget.

That failed 3 GiB trial changed only a discarded configuration input, not a
native Turbopack target. Keep it distinct from the enforced Node old-space
policy when profiling or changing the build.

The guard samples cgroup `memory.current` and selected `memory.stat` fields
about every 3 seconds during the build, prints trajectory lines about every 15
seconds, then reports sampled maxima before cgroup `memory.peak`,
`memory.events`, and selected final-read `memory.stat` values. If sampled max
anon or `memory.peak` exceeds the advisory budget, it prints a loud
`WOULD EXCEED` warning, but the guard exits with the wrapped build's status.
It still fails closed when cgroup v2, the root memory controller, passwordless
`sudo`, or peak accounting are unavailable.
Disabling the guard in Linux CI requires `MURPH_HOSTED_WEB_BUILD_MEMORY_GUARD=0`
and logs a prominent warning that the Vercel Standard-machine memory budget is
not being measured.
Local non-Linux wrapper validation may use
`MURPH_HOSTED_WEB_BUILD_MEMORY_GUARD_MODE=passthrough`; that mode is rejected in
CI and does not prove cgroup accounting.

Flipping back to enforcement means restoring the `memory.max`,
`memory.swap.max`, and `memory.oom.group` writes after the cold build fits under
the advisory budget with the machine-model reserve intact.

The hosted schema now includes the canonical member slices, hosted email
authorization, device-sync web ownership models, the anonymized hosted
assistant-runtime issue sink, canonical hosted mailbox rows, hosted workspace
checkpoints, and hosted runtime logs/status.
This branch is a greenfield hosted-runtime cutover. If you have an older local
database from the superseded run/ingress/cursor chain, reset it before
reapplying migrations.

## Production deployment ownership

The Vercel Git integration is the only production deployment owner. Every
commit pushed to `main` creates one managed production candidate; no
repository ignore command may suppress that candidate. The candidate remains
off the production domains until its configured Deployment Checks, including
`Temporal Web production admission`, pass for that exact candidate commit. Required main checks retain independent
SHA-scoped proof. Web admission finishes its active candidate and keeps only the
newest waiting run, using GitHub's existing concurrency group. Public main may
advance during proof: both controllers require the tested SHA to remain an
ancestor of the observed protected-main tip. Private main and live Temporal
reader/routing/target freshness remain required. Vercel's managed Git integration
continues to own production ordering and promotion; admission never promotes an
artifact itself. Deploy the private ancestry-aware consumer before this public
controller. Verify one candidate reaches production while a later merge is still
being checked, then verify a delayed older check cannot replace a newer release.

Admission explicitly publishes the `Temporal Web production admission` commit
status for the exact candidate SHA: pending before proof, then success only after
the entire admission job succeeds. A dependent finalizer publishes failure for
failed, canceled, or skipped admission. This delivers the final result through
Vercel's supported commit-status channel when its imported GitHub check remains
running after job completion. Status publication failures fail their job; they
never authorize promotion or disable the configured Deployment Check. The
finalizer requires proof from the same workflow attempt: rerun the whole
admission workflow after notification failure, not only its publishing job.

A separate `Temporal Web Admission Cancellation` workflow consumes completed
cancellation events outside the admission concurrency group. Superseded waiting
runs never start their own finalizer, so this notifier publishes failure for the
exact canceled candidate after checking current run identity and attempt. It
skips newer attempts and existing successful admission, never publishes success,
and does not check out candidate code or use private deployment credentials.

Do not deploy production from the local CLI, promote an existing deployment,
use Instant Rollback, or force-promote past a Deployment Check. Those paths do
not create fresh compatibility evidence against current private `main` and live
Temporal readers. Vercel access must withhold Full Production Deployment
authority from ordinary operators and automation. Recover by reverting or
forward-fixing on `main`; the new commit creates a fresh managed deployment and
reruns production admission before domains move.

## Local dev aids

Dev-only helpers for iterating on UI. All guarded by `process.env.NODE_ENV !== "production"` and removed from the production bundle.

- `/join/<inviteCode>?preview=<stage>` and `/join/<inviteCode>/success?preview=<stage>` render any signup-flow stage without a real invite. Stages: `invalid`, `expired`, `verify`, `checkout`, `messaging-setup`, `blocked`, `active`, `active-pending`. Disables the status-refresh poll so the mocked status is not overwritten.
- CSP allows `https://ui.sh` only in development so the `ui-picker` toolbar can load during design iteration. Production CSP is unchanged.

## APNs provider signing

`APNS_TEAM_ID` and `APNS_KEY_ID` identify the Apple provider. Set the non-secret
`APNS_KMS_KEY_VERSION` to the full KMS version resource name to sign ES256
provider tokens through the existing hosted-crypto Vercel OIDC / Google KMS
client. That mode never reads `APNS_PRIVATE_KEY`, including on signing failure.
Without a KMS version, the transitional `APNS_PRIVATE_KEY` PEM path remains.
Missing credentials or failed signing produce `failed`, with no static-key
fallback. Tokens are reused for 40 minutes; concurrent refreshes share signing.

Game delivery and Apple Health reopen reminders prepare the provider token
outside transactions, before their final route/session or eligibility checks.
Apple Health still checks configuration before claiming a reminder. Once claimed,
a failed or superseded send consumes that step; there is no retry queue.

This rollout rotates the Apple key, not just its storage:

1. Create a **new** APNs key in Apple Developer and retain its new key ID.
2. After the separate import-tool PR lands, import the new `.p8` using
   `scripts/import-signing-key-to-kms.sh projects/murph-495013/locations/global/keyRings/murph-hosted/cryptoKeys/apns-provider-token ec-sign-p256-sha256 <AuthKey.p8>`.
   The key is import-only `EC_SIGN_P256_SHA256`; its initial imported version is 1.
3. Set `APNS_KMS_KEY_VERSION` to
   `projects/murph-495013/locations/global/keyRings/murph-hosted/cryptoKeys/apns-provider-token/cryptoKeyVersions/1`
   and `APNS_KEY_ID` to that **new Apple key ID** together in Vercel production.
   Keep `APNS_TEAM_ID`. The existing `vercel-hosted-crypto` service account
   already holds `roles/cloudkms.signer` on this key.
4. Deploy and verify a push. A missing import, mismatched key ID/version, or
   federation/signing failure stops pushes; the old PEM cannot rescue KMS mode.
5. Delete `APNS_PRIVATE_KEY`. After all old deployments drain, revoke the **old**
   Apple key, never the new key imported into KMS. Remove the transitional PEM
   code in a follow-up after rotation is verified.

## Local verification

- `pnpm --dir apps/web lint`
- `pnpm --dir apps/web typecheck`
- `pnpm --dir apps/web test`
- `pnpm --dir apps/web verify`

Notes:

- For local dev with hosted secrets, run `cd apps/web && pnpm dev` so Vercel
  injects the linked project's development env without writing a local env file.
- Hosted local cross-app startup probes `GET /api/internal/health` instead of
  the homepage so E2E readiness depends on the web process being alive, not on
  landing-page-only imports.
- `apps/web/prisma.config.ts` reads `DATABASE_URL` from the process environment only.
- `pnpm --dir apps/web dev` keeps interactive Next dev artifacts under
  `apps/web/.next-dev`.
- `pnpm --dir apps/web build` and `pnpm --dir apps/web start` use `apps/web/.next`.
- Treat `apps/web/.next`, `apps/web/.next-dev`, and `apps/web/.next-smoke` as
  generated local artifacts that must stay out of commits and raw source bundles.
- Hosted internal cron paths accept only Vercel cron bearer auth via
  `CRON_SECRET`.
- `/api/internal/device-sync/apple-health-reopen-push/cron` runs every 15
  minutes and sends the "Open Murph" push to members whose phone stopped
  delivering Apple Health data. It reads Web-owned facts only, sends through the
  existing Apple push sender, and does not signal Temporal or wake Cloudflare.
  Count sends with `SELECT outcome, count(*) FROM apple_health_reopen_push
  WHERE created_at > now() - interval '1 day' GROUP BY outcome`.
- `/api/internal/hosted-runtime/latency-alert/cron` scans existing Web-owned
  latency and durable mailbox-progress facts every five minutes. It does not
  signal Temporal, wake Cloudflare, or participate in message processing. It
  also runs the runtime-log incident monitors, including the provider request
  rejection alert, which emails when the model provider refuses foreground
  replies; see
  [the runtime log database notes](../../docs/hosted-runtime-log-database.md#provider-request-rejection-alert).
- Hosted Stripe reconciliation now commits local billing facts plus inline
  `member.activated` hosted mailbox input first, then performs activation-path
  managed-user crypto provisioning. Later successful invoices for an already
  active member must not append a new activation welcome or trigger another
  Resend welcome email.

## Main routes

Public product routes:

- `GET /changelog` renders the newest dated edition.
- `GET /changelog?edition=YYYY-MM-DD` renders one older dated edition at a stable canonical URL;
  item links generated by the changelog feed include the owning edition and anchor.
- `GET /api/changelog` returns the bounded product update feed.

Game bearer-authenticated writes include
`POST /api/game/v1/games/:id/challenges` with `{ "entryId": string }`, returning
`{ "ok": true, "game": GameView | null }`. It applies the current-terms write
gate and returns HTTP 409 `CHALLENGE_USED` when the viewer's budget is spent.
The [weekly game specification](../../agent-docs/product-specs/weekly-game.md#prove-it)
owns the full Prove it eligibility, retry, view-field and rollout contract.

Browser-facing wearable connection start/completion routes:

- `POST /api/connect-sources/:sourceId/start`
- `GET /device-sync/connect/complete`
- `/connect` keeps Apple Health outside those browser authorization routes and
  links to the approved Murph iOS app, where HealthKit permission is owned.
- A verified WHOOP completion explains the Apple Health relay path and links to
  the Murph iOS app; messaging returns ask Murph to finish that setup in chat.

Hosted settings-authenticated wearable routes:

- `GET /api/settings/device-sync`
- `GET /api/settings/device-sync/connections/:connectionId/status`
- `POST /api/settings/device-sync/connections/:connectionId/disconnect`
- `POST /api/settings/email/sync`

Assertion-authenticated browser-to-agent bridge routes:

- `POST /api/device-sync/agents/pair`

Public provider-facing routes:

- `GET /imessage/card/v1/:payload.png` renders one bounded immutable V1-V5
  nutrition, generic-table, workout, or challenge-standings presentation for
  Linq's static Messages fallback. Production challenge-standings producers
  replace the challenge title and ranked labels with fixed ordinal presentation
  before encoding, while exact names remain only in the native fragment and
  semantic captions. The route accepts no query string, canonical reference,
  credential, tracking reference, or authority; it performs no database or
  remote read and returns private no-store/no-index headers. Deploy the
  compatible native reader first, this route second, and its runtime producer
  last.
- `GET /api/device-sync/oauth/:provider/callback`
- `POST /api/device-sync/webhooks/:provider`
- `GET /api/device-sync/webhooks/oura`
- `GET /api/device-sync/webhooks/strava`
- `POST /api/hosted-onboarding/linq/webhook`
- `POST /api/hosted-onboarding/telegram/webhook`

Hosted agent-session routes:

- `POST /api/device-sync/agents/pair`
- `POST /api/device-sync/agent/session/revoke`

Companion authentication remains supported through the shared session owner.
Local wearable token export, refresh and heartbeat routes are retired.

Internal hosted maintenance and Cloudflare callback routes:

- `POST /api/internal/device-sync/connect-targets/:connectTarget/connect-link`
- `POST /api/internal/device-sync/runtime/snapshot`
- `POST /api/internal/device-sync/runtime/apply`
- `POST /api/internal/device-sync/runtime/dirty-pending`
- `POST /api/internal/device-sync/runtime/dirty-ack`
- `POST /api/internal/device-sync/reconcile`
- `POST /api/internal/hosted-execution/usage/record`
- `POST /api/internal/hosted-execution/plan-usage/tool`
- `POST /api/internal/hosted-execution/usage/diagnostics`
- `POST /api/internal/hosted-execution/subscription/tool`
- `POST /api/internal/hosted-mailbox/fetch`
- `POST /api/internal/hosted-mailbox/payload/fetch`
- `POST /api/internal/hosted-mailbox/email-ingress`
- `GET /api/internal/hosted-runtime/status`
- `POST /api/internal/hosted-runtime/log`
- `POST /api/internal/hosted-runtime/owner-released`
- `GET /api/internal/hosted-workspace`
- `POST /api/internal/hosted-workspace/checkpoint`
- `POST /api/internal/computer/runs`
- `POST /api/internal/computer/runs/:runId/act`
- `POST /api/internal/computer/runs/:runId/os-control`
- `POST /api/internal/computer/runs/:runId/pause-for-user`
- `POST /api/internal/computer/runs/:runId/finish`
- `GET /api/internal/hosted-onboarding/stripe/cron`
- `GET /api/game/v1/health/feed` with the cron secret (each minute: answers 204 and keeps the feed's own function ready for the app's next open)
- `GET /api/internal/hosted-growth/usage-referral/cron`
- `GET /api/internal/hosted-runtime/latency-alert/cron`
- `GET /api/internal/device-sync/apple-health-reopen-push/cron`

The signed device-sync reconcile request includes only `connectionId`. Web
places the request on the existing manual-reconcile wake and carries no
canonical health-event identities or overwrite policy; the vault event spine
keeps member revisions live while connected-source baselines advance.

The old staged-payload and deleted import completion/release callback routes
are gone. Cloudflare no longer round-trips through broad mirror CRUD routes,
deleted sharing CRUD, local-vault import callbacks, or an outbox drain route. It
still uses narrow signed hosted-web callbacks for execution-time device-sync
runtime snapshot/apply, device connect-link starts, direct hosted usage
recording, member-bound plan-usage reads, mailbox/workspace runtime status plus
log callbacks, and the pointer-only runtime owner-release recheck handoff.

## Hosted onboarding routes

Hosted onboarding surfaces:

- `GET /`
- `GET /join/:inviteCode`
- `GET /join/:inviteCode/success`
- `GET /join/:inviteCode/cancel`
- `GET /api/hosted-onboarding/invites/:inviteCode/status`
- `POST /api/hosted-onboarding/invites/:inviteCode/send-code`
- `POST /api/hosted-onboarding/invites/:inviteCode/send-code/confirm`
- `POST /api/hosted-onboarding/invites/:inviteCode/send-code/abort`
- `POST /api/auth/otp/send`
- `POST /api/auth/otp/verify`
- `POST /api/auth/telegram/verify`
- `POST /api/auth/complete`
- `POST /api/auth/session`
- `POST /api/hosted-onboarding/billing/checkout`
- `GET /api/hosted-onboarding/billing/success`
- `POST /api/hosted-onboarding/linq/webhook`
- `POST /api/hosted-onboarding/stripe/webhook`

Authenticated Settings usage-credit surfaces:

- `POST /api/settings/billing/usage-credit/checkout`
- `POST /api/settings/billing/family/members/:memberId/usage-credit/checkout`
- `GET /api/settings/billing/usage-credit/purchases/:purchaseId`
- `POST /api/settings/billing/usage-credit/purchases/:purchaseId/expire`

The onboarding lane is intentionally thin:

- Linq or the public landing page can start phone-bound signup.
- Better Auth handles primary login and renewable sessions through a closed
  encrypted adapter. Explicit settings routes combine new-contact proof with
  an independently approved, member/session/action-bound mutation. Passkeys
  authorize sensitive actions; primary login alone cannot replace protection.
- Hosted onboarding grants one non-expiring starter-usage balance without
  creating Stripe state. Paid-plan Checkout uses subscription mode and
  `invoice.paid` is the positive subscription-entitlement source. The separate
  authenticated Settings usage-credit flow uses one-time payment mode and
  never changes subscription entitlement.
- Hosted webhook receipts are retry journals for receipt-local side effects,
  not a second execution lifecycle authority.
- Temporal-bound execution from onboarding and exact message ingress appends
  canonical hosted mailbox input first. Device-sync webhook freshness records
  dirty state in the same transaction, appends a bounded `device-sync.wake`
  mailbox handoff only on clean-to-dirty transitions, then signals Temporal by
  mailbox pointer. Post-commit signal failures are logged as best-effort
  mailbox handoff failures. The dirty row stays the source of truth until the
  runtime checkpoints it.
- Verified email sync updates canonical hosted email-authorization facts in web
  storage; it does not write hosted execution env.

Session reads in `src/lib/better-auth/session.ts` use a session-only Better Auth
logger. Only the pinned `getSession` catch's exact error-level
`INTERNAL_SERVER_ERROR` call with one argument makes a best-effort
`console.error("Hosted auth session read failed.", { observedErrorCategory })`
call through the existing Vercel structured console pipeline. The observation
classifies the thrown value before Better Auth replaces it with
`INTERNAL_SERVER_ERROR` / `FAILED_TO_GET_SESSION`; it does not establish the
underlying root cause or which awaited operation failed.

`observedErrorCategory` is a closed, source-owned vocabulary:

| Observed value | Category |
| --- | --- |
| Exact Prisma known-request or initialization error, own data code `P1001` | `database_unreachable` |
| Same, code `P1002` or `P1008` | `database_timeout` |
| Same, code `P2024` | `database_pool_timeout` |
| Same, code `P2034` | `database_transaction_conflict` |
| Same classes, any other, absent, malformed or accessor code | `database_unknown` |
| Exact `AuthRecordChangedError` | `auth_record_changed` |
| Exact native `TypeError`, `RangeError`, `SyntaxError`, or `Error` | `native_type`, `native_range`, `native_syntax`, or `native_error`, respectively |
| Anything else, including unrecognized subclasses, plain objects and proxies | `unknown` |

Classification checks native error branding and immediate prototype identity;
it reads only own data descriptors for Prisma `code` / `errorCode`. It never
evaluates error getters or copies library messages, raw errors, names, codes,
URLs, queries, tokens, identities, credentials, stacks, causes or nested payloads.
The emitted object contains only `observedErrorCategory`. Classification or
console failure cannot change the session result. The original library mask,
status/body, APIError passthrough, browser/native transport and refresh behavior
remain unchanged. Success and anonymous reads emit nothing; failures after
`getSession` remain with their existing owners. Other Better Auth constructions,
including logout, retain disabled library logging, and unrelated messages on
the session instance are discarded. This adds no I/O beyond the existing console
pipeline, state, retries, validation or authentication decisions. The regression
tests use the actual pinned library with synthetic local database/crypto
boundaries; their injected causes are not evidence of a production occurrence.

Current hosted billing assumptions:

- Starter enrollment requires no Checkout. Paid hosted onboarding uses Stripe
  subscription mode, while current one-time Checkout uses the fixed
  usage-credit catalog for eligible personal, hosted group, and Family-member
  destinations.
- The launch tiers are monthly Stripe subscription prices; annual checkout is disabled for now.
- `invoice.paid` is the paid activation and paid-cycle source of truth.
- `checkout.session.completed` binds subscription references only;
  `customer.subscription.*` does not newly activate paid access before the
  accepted paid invoice.
- Subscription chargebacks, disputes, and refunds suspend hosted access pending
  manual review. Matching usage-credit financial reversals are intercepted
  before subscription handling. Live financial-state changes append capped
  signed `refund_adjustment` or `dispute_adjustment` entries against unused
  credit, with positive entries restoring only value previously revoked.
  Reconciliation failures remain in the durable Stripe retry lane and never
  silently suspend the subscription.
- New eligible hosted members receive one semantic-keyed $4.50 starter grant
  through the existing usage-credit ledger. Duplicate web, companion, invite,
  retry, and direct-iMessage enrollment paths converge on that grant. There is
  no trial expiry, trial-extension operation, or new-user Stripe subscription.
- `/ops/usage` is the operator-only allowance inspection and recovery surface.
  It derives personal-member and synthetic-group message activity from retained
  canonical mailbox rows, derives all-time priced AI cost from immutable usage
  rows, and labels the mailbox retention boundary. The ordinary list keeps its
  25-row primary-key cursor pages. URL-backed search has no page controls and
  accepts only one complete hosted ID, one exact verified email, or four final
  phone digits. Email lookup uses the existing blind-index read candidates and
  never selects or decrypts the encrypted address; phone lookup uses only the
  persisted masked hint. Search hydrates at most 100 ID-ordered matches and
  explicitly asks the operator to narrow the query when a 101st match proves
  overflow. Capped or multi-member email/phone candidates are discovery-only;
  row mutations remain locked until exact hosted-ID lookup resolves one target.
  Submitting or clearing a query closes any open row confirmation and locks the
  old result set's row mutation paths until the new server render arrives.
  Whole-population summary totals remain unfiltered.
- The table and reset reuse the runtime's canonical allowance gate. A row reset
  verifies the displayed current-period and usage-credit versions. Paid,
  Family, and container resets atomically clear current included spend and the
  block. An exhausted canonical Starter reset instead appends one fresh $4.50
  grant under the beneficiary lock, keyed to the displayed ledger version, then
  clears the derived period. The distinct Ops grant source is excluded from
  Starter enrollment and conversion metrics. Both paths release only that
  capacity epoch's logical notice claim, preserve immutable usage, prior grants
  and debits, purchased and referral credit, billing state, mailbox rows, and
  delivery history, and refuse to race an in-flight notice dispatch. After
  commit the route signals the existing runtime recheck; a rejected or
  bounded-timeout wake is returned as a committed partial result with a
  wake-only retry. For Starter recovery, the page reconstructs that wake-only
  action after close or reload from the active Ops grant and unconsumed mailbox
  work previously denied for usage. The table reads its decision and reset
  version in one short repeatable-read transaction per admitted row, processed
  sequentially, and derives blocked/available only from that canonical decision
  rather than the potentially stale persisted
  marker. Historical notice status is displayed independently from current
  admission. A later crossing reuses the logical claim key but receives a fresh
  durable delivery ID and provider idempotency key. Generic runtime and webhook
  delivery fences keep deterministic durable IDs for latency and receipt
  correlation.
- `Reset everyone` requires the exact typed phrase, ignores any active search,
  and walks ascending hosted IDs in authenticated same-origin batches of 10.
  Partly used as well as exhausted Starter accounts receive only the deficit
  between their remaining Starter grants and the standard $4.50 allowance;
  separate purchased and referral credit stays intact. Current period spend
  is cleared, while already-full zero-spend Starter accounts are unchanged.
  Members are reset sequentially through the same canonical transaction; one
  stale re-read is allowed, the batch stops before acknowledging a remaining
  failure, and each runtime wake begins only after that member commits. The page
  reports processed/reset/unchanged/skipped/pending-wake/failed outcomes, loops
  one request at a time while open, records the unfiltered starting population
  as a reference, and makes clear that the live population can change. An
  operator-requested pause takes effect after the current acknowledged batch
  and resumes the same operation from that cursor. Known failures use the same
  resume boundary. Ambiguous population responses may rewalk from the
  beginning with the same browser-generated operation UUID. Pending-wake
  recovery instead pages only that UUID's existing receipts and never re-enters
  population mutation. It can be hidden without locking ordinary search or row
  recovery, remains hidden across remounts and search navigation until the
  operator explicitly reopens it under the same UUID, or is cleared after a
  transient warned abandonment. One append-only
  per-member receipt is written atomically with the first reset outcome; replay
  returns that outcome without clearing later included usage or duplicating a
  consumed Starter grant, and can repeat only a required post-commit runtime
  wake. The same locked transaction reads the live gate and exact period: a
  valid included allowance with no materialized zero-usage row commits a skip
  and advances, while accounting that commits first leaves a period for the
  reset to observe. The dialog claims completion only after a pass has no
  pending wake. It
  does not snapshot the population, pause usage, overlap interactive
  transactions, or add a campaign, queue, scheduler, or duplicate usage read
  model.
- Delayed legacy Stripe trial objects remain eligible only for exact bounded
  reconciliation or cleanup. They cannot create, extend, or restore free
  access; starter capacity and paid invoices are the current authorities.
- The legacy provider-object drain is complete: an authenticated production
  apply retired 69 exact candidates, then its automatic verification reported
  zero remaining candidates and convergence. The one-time Ops control, batch
  route and service, CLI, and checkout-time per-member cleanup owner were
  removed. Ordinary paid Checkout no longer retrieves or cancels a legacy
  subscription. Keep the accepted legacy Pulse Price plus delayed-event,
  Family-conversion, and account-deletion guards through the maximum
  delayed-event and manual-replay horizon; then remove that remaining bounded
  compatibility together in a separate contracting change.
- `/ops/email` is the operator-only member email composer. It accepts up to 100
  explicit hosted member IDs plus one plain-text subject and body. Preview
  resolves verified email first and falls back to the stored Stripe checkout
  email, while returning member eligibility only and never returning an email
  address.
- Send re-reads current member suspension and recipient state and requires the
  exact 24-hour signed Preview. Unknown members, account-deletion-suspended
  members, and members without a recipient stay skipped. Ready recipients are
  submitted as separate emails in one strict Resend batch with a Preview-bound
  idempotency key, so an ambiguous response can be retried without duplicate
  delivery. Logs contain aggregate counts and safe provider status only.

## Bundled Web fonts

`app/font-assets.ts` uses `next/font/local` and committed WOFF2 assets so Web
builds never fetch Google Fonts. Keep the existing CSS variables, Fraunces
400/600, DM Sans 100–1000, and DM Mono 400 when updating these assets.
The separate TTF assets used for social cards remain unchanged.

Font sources and licenses:

- `Fraunces-400.woff2` and `Fraunces-600.woff2` are lossless WOFF2 encodings of
  the adjacent committed TTF files. They retain all 624 character mappings.
- `DMSans-Variable.woff2` comes from `ofl/dmsans/DMSans[opsz,wght].ttf`, with
  optical size pinned to the default 9 used by the previous Google loader and
  the complete weight axis retained. It has 403 character mappings.
- `DMMono-400.woff2` comes from `ofl/dmmono/DMMono-Regular.ttf` and retains all
  381 character mappings.
- Upstream files and the three adjacent `*-OFL.txt` licenses come from
  [Google Fonts commit 23e54b5](https://github.com/google/fonts/tree/23e54b51ddffbc7713c583748e3bd86f62b1fa4a/ofl).

To refresh, review the upstream font and license changes, use FontTools
`varLib.instancer` to pin DM Sans `opsz=9`, and encode with
`TTFont.flavor = "woff2"` and Brotli. This is asset preparation only, never a
build step or application dependency. Verify the local loader emits all four
files without Google responses, then check the rendered families and weights.

### Private usage diagnostics

The signed `usage/diagnostics` callback reads only the callback-bound private
member's existing `hosted_ai_usage` ledger. Its strict request accepts `days`
(default 7, maximum 31) and `limit` (default 10, maximum 20); it never accepts
member identity, SQL, or arbitrary filters. Group runtimes and inactive access
are denied; exhausted private members may still inspect usage. Operator tasks
are excluded. One index-bounded SQL window aggregates recorded allowance costs,
token counts, models, trigger/feature sources, and the most expensive turns.
A source joins available `triggerKind` and `featureKey` with a colon, keeping
reaction classification distinguishable from ordinary conversation work. Model/source
groups are capped at 20 with explicit truncation flags. Costs are allowance
consumption, not additional card charges; unaccounted rows are identified and
historical charges are never recalculated using current prices. Only rows whose
canonical `allowance_counted` flag remains true contribute cost; forgiven or
otherwise uncounted rows retain their workload counts/tokens but not allowance
cost. `coverage.allowanceExcludedRecords` reports their count in the window.

The response projects only existing normalized v2 tool-profile labels, counts,
and output bytes from the latest retained profile of each selected turn. Missing
or legacy profiles report unavailable; truncated profiles report partial.
Bytes are not tokens or independently attributable tool cost. The current Sol
and Luna rate table derives from the canonical allowance-pricing constants,
including Standard, Flex, and Priority multipliers. No prompts, tool bodies,
raw usage, member identifiers, or copied vault ledger are returned.

Roll out this Web callback and its shared response reader before enabling the
Cloudflare runtime port and assistant tool. The capability is absent in local
runtimes without that port. Keep the compatible Web callback through runner
convergence and any rollback window.

New managed automation usage records use fixed workflow feature keys (including
Morning Journal, research, and the weekly usage review).
They derive only from the runtime-bound built-in occurrence identity and do not
change model selection or pricing. Older generic `assistant_cron` or internal
reply rows remain generic; diagnostics cannot reconstruct their workflow names.

Weekly usage audits use `/api/internal/hosted-execution/usage/feedback`, the
existing feedback parser and persistence owner, and the existing app-session
HMAC key with a separate domain. The persisted id binds the callback member and
stable occurrence key without storing member linkage or an enumerable unkeyed
hash. Missing key configuration fails closed. Deploy Web first, then the Worker
allowlist and runtime producer; older Web returns 404 and the producer must not
fall back to ordinary member-linked feedback. Ordinary feedback remains unchanged.

## Focused local diagnostics

Run focused Web tests from the repository root with
`pnpm exec vitest run --config apps/web/vitest.config.ts apps/web/test/game-rules.test.ts`.
The direct config also accepts an app-directory launch and honors
`MURPH_VITEST_MAX_WORKERS`. Use one file worker for suites sharing a synthetic
database; concurrency inside a test remains available.

Use a file for Web diagnostics:
`pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/check-vercel-machine-routes.ts`.
Avoid `tsx --tsconfig apps/web/tsconfig.json -e`: this pinned combination can exit
successfully without evaluating inline code. Require an explicit result from
the diagnostic, not just a zero exit status.

## Retired browser live voice

Browser live voice is retired. The `/voice` page, `/api/voice` admission route,
voice design studies and browser call client are removed. Messaging voice memos
and historical usage records remain supported.

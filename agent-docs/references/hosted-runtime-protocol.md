# Hosted Mailbox Runtime Protocol

Last verified: 2026-11-19

## Postgres runtime authority

[Hosted Postgres runtime ownership](hosted-postgres-runtime.md) owns execution
authority, upload recovery, deployment skew and deferred schema cleanup. The UserRunner class,
binding, source bridge, temporary capability and finished migration state machine
have been retired. Terminal wire fields remain for deployed readers. Web/Postgres
owns admission and resources; native containers and Temporal retain execution
and scheduling responsibilities. The current owner document supersedes older
coordination details below. Mailbox, workspace, assistant, delivery, and historical
latency-field contracts continue to apply.

## Decision

Hosted execution is hard-cut to an exact-event mailbox plus
workspace-checkpoint protocol, with device-sync webhook freshness represented by
web-owned dirty state instead of mailbox fanout.
There is no executor-facing `HostedRun` protocol.

The live ownership split is:

- `apps/web` owns hosted product/control-plane facts, encrypted mailbox rows,
  latest workspace checkpoint metadata, redacted runtime status, and bounded
  redacted runtime logs. For Linq and Telegram conversation webhooks, it verifies
  and appends in web-owned code, then signals the per-user hosted Temporal
  workflow by opaque mailbox item pointer only.
  Cloudflare Email ingress appends the same canonical mailbox item through a
  signed web callback and uses a signed pointer-only web callback to signal that
  same Temporal workflow.
  Device-sync webhook freshness is different: web records per-webhook
  trace/audit facts, upserts per-connection dirty resources/revisions,
  appends one deterministic `device-sync.wake` mailbox handoff if the connection
  transitioned from clean to dirty, and completes trace acceptance in the same
  transaction. The post-commit Temporal signal carries only the mailbox pointer.
  Routine Junction daily totals defer that handoff up to sixty minutes; the
  scheduled recovery command releases due deadlines (see
  `docs/device-sync-hosted-control-plane.md`). Otherwise there is no periodic
  dirty-row recovery sweep. The existing scheduled
  mailbox-handoff sweep may re-signal one exact unconsumed `device-sync.wake`
  pointer per user after a failed first signal; it does not scan dirty state.
  The runtime pulls pending dirty rows through the required signed dirty-pending
  callback and acks checkpoint-safe handoff through the required dirty-ack
  callback.
  Stripe webhook ingress verifies the raw Stripe request locally, records only
  minimal receipt state in Postgres, and may start a separate Vercel Workflow
  with only the Stripe event id to retry reconciliation. Any appended activation
  work wakes the hosted runtime through the same Temporal signal path.
- `apps/cloudflare` owns container invocation, encrypted object plumbing, and
  authenticated transport to the Web/Postgres runtime owner. Postgres holds one
  foreground write fence for the invocation; the Worker passes the single
  `runnerIdleTtlMs` runtime policy.
  The optional invocation field replaces `idleCheckpointDelayMs`: older runtimes
  ignore the new field and retain their safe legacy default during staged or
  interrupted releases. Updated runtimes ignore the retired field and use the
  ten-minute default when the new field is absent. Do not dual-write the retired
  field: only runtimes with deferred-Ask deadline handling may adopt the longer
  window. This supports either deployment order without a compatibility flag.
  The runtime, not the host, keeps dirty state warm through the configured idle
  floor after foreground-priority input. Background-only assistant progress
  checkpoints as soon as its work settles; it neither creates nor extends that
  quiet window. Claimed detached Asks publish their existing expiry before
  preparation dirties the workspace, protecting preparation and execution until
  settlement or expiry. Both detached Ask and clinical enrichment controllers
  pause before snapshots. Outside the existing exact-Ask barrier, detached Ask
  resumes only for observed foreground conversation work (including an initial
  batch) or work admitted through the full mailbox path when no ready durable
  checkpoint effects remain. A due committed assistant wake permits only
  checkpoint-safe system import; that import and routine checkpoint/effect
  follow-up passes do not themselves resume Ask.
  Detached Ask stays paused through checkpoint-only effect drain and return.
  Its admission paths remain gated by background abort and owner handoff.
  Clinical enrichment retains its existing foreground-pass resume boundary,
  and also continues after a checkpoint when it is the only due work, within
  the ten-minute bound in `ARCHITECTURE.md` § Hosted Clinical Records. Its
  finished pages share one checkpoint per extraction window, as described there.
  Shutdown and owner handoff still abort and requeue the exact child. Other
  active-child deadlines and save-before-effect ordering still apply. This lets
  background runs reach ordinary container cleanup, including its 60-second
  safety recheck, without another runtime idle delay.
  The exact assistant wake projected directly by the current foreground
  assistant phase may run once before that floor without checkpointing. The
  exact phone-call-result, usage-referral-reward, legacy `aask_done_*`, and
  current `aask_private_*` private
  Assistant Ask notification families may also run queue-only through their
  causal outbox intent after fresh conversation work has priority; generic
  notifications remain excluded. Non-idempotent provider work still waits for
  the resulting durable checkpoint.
  Inherited or committed wakes and durability barriers remain checkpoint-first.
  When the assistant phase disproves a persisted due `assistant` or
  `assistant_delivery` default wake, it requests the existing projection-only
  checkpoint on an empty frontier or model-free device handoff. It checks the
  authoritative outbox before disproving delivery work. That checkpoint clears
  or advances the schedule even without application progress. Real pending
  deliveries and future cron work remain projected; newly pending input and
  unavailable scheduling authority retain their normal execution or retry paths.
  At the idle floor, or on shutdown, the runtime checkpoints remaining dirty
  state before returning success. New foreground-priority admissions reset the
  batching window; cleanup-only work and empty probes do not. Post-checkpoint
  effects retain save-before-effect ordering and checkpoint their resulting
  dirty state without another full quiet window.

  Successful idle publication ends assistant wake and deferred device service
  in that invocation. Conversation input can still resume foreground work and
  renew the idle window; host wake admission stays open until invocation return.
  Background system work stays quiesced, and due assistant or deferred device
  wakes remain successor work.
  Required projection, receipt, and acknowledgement effects keep their existing
  save-before-effect ordering and may require a follow-up checkpoint. An empty
  service of a presented assistant wake replaces the carried wake with its
  explicitly computed schedule, including no next wake; an omitted schedule
  retains the unserviced obligation.

  Conversation retention is separate: the existing activity callback transports
  original trusted receipt epoch milliseconds and child health publishes their
  process-local maximum as `conversationActivityReceivedAtEpochMs`. No callback
  on an uncertain read or a synthetic/self-authored input may mint warmth.
  RunnerContainer uses the SDK's persisted `onActivityExpired` schedule for that
  receipt plus ten minutes, independent of generic activity timeout renewals.
  It yields to active operations or uncertain health and retries safely; once
  drained, expired or background-only work gets no fresh grace. The existing
  completion acknowledgement, interaction generation, and exact stop fences
  remain authoritative. A new process starts with no watermark; DO reactivation
  recovers the native SDK task and rereads live health. The preceding health key
  is temporarily an alias of receipt time only; DEPLOY.md owns its bounded
  consumer-first rollout and removal. There is no pending idle-checkpoint
  Durable Object state, idle checkpoint lease, idle checkpoint alarm, or
  host-owned shutdown checkpoint invocation. Pointer-only Temporal signals,
  checkpoint rechecks, and durable published next-wake facts are unchanged.
  When hosted runtime crypto is configured, Cloudflare fetches signed
  ingress/runtime root envelopes from web through the signed
  `/api/internal/hosted-runtime/crypto-context` callback, verifies the authority
  signature, and unwraps only its `cloudflare-automation-secret` recipient. The
  signed full envelopes are disclosed to preserve signature verification over
  the web-authored body; Cloudflare still has no GCP KMS decrypt authority.
  Current and historical root callbacks are signed, user-bound,
  workspace-scoped resource authority. They do not repeat operation admission:
  Temporal and UserRunner own mode-aware runtime admission (including
  `inbox_media_retention` for an inactive member), Settings vault export owns
  app-session, MFA, and consent admission, and ordinary browser-vault, media
  staging, and ingress owners keep their existing active-access gates. This
  separation lets paused-member retention and an explicitly authorized
  Settings export restore encrypted workspace state without reopening ordinary
  assistant or model work.
  During active mailbox import, the container opts into Worker-side inline
  conversation decryption on its existing mailbox fetch. The Worker validates
  the current write fence, forwards the signed fetch to Web, and decrypts fresh
  inline conversation items using one ingress context per batch. It returns an
  ephemeral parsed `decodedWake` beside the original ciphertext. Only the
  Cloudflare runtime port accepts that field; canonical Web mailbox parsing
  discards it. Runtime keeps its existing identity, routing and import checks.
  Consumed, system and sidecar items retain lazy processing. An unsuccessful
  optional decode retains the original item so one bad payload cannot fail
  unrelated lanes; ordinary import still owns that item's decode failure/retry.
  Old containers omit the opt-in; old Workers return the original ciphertext,
  and new containers keep the existing decode endpoint for that response and
  for sidecars. Both directions of Worker/container skew are supported, with no
  Web deployment dependency or persisted schema change. After convergence,
  fresh inline messages omit the second request and its write-fence RPC.
  On a Worker signed-envelope cache miss, the forwarded mailbox fetch also
  requests `includeIngressCryptoContext`. After its existing member/consent and
  allowance checks, Web attaches `ingressCryptoContext` only for fresh inline
  conversation items and a provisioned workspace. It reads one already-signed
  ingress envelope per batch, never runtime roots or plaintext keys. The Worker
  verifies the supplied context through the existing user/domain/signature and
  recipient checks, then reuses the bounded encrypted-envelope cache (five-minute
  ceiling). The extension is stripped before returning the mailbox to the
  container. Cache hits request no envelope read. An old Web response omits the
  extension and retains the existing context callback; old Workers never request
  it. Either Worker/Web rollout order is safe. Unavailable optional context leaves
  lazy decode/retry ownership intact, and historical-root lookup is unchanged.
  Retire the opt-in once the supported Worker/runner rollback floor and all warm
  callers consume decodedWake; the decoder remains for lazy sidecar/system work.
  The container must not receive ingress root keys, callback-signing private
  material, private JWKs, or a root-fetch capability for mailbox import.
- `packages/assistant-runtime` restores the local runtime, imports mailbox
  rows, stages assistant input, runs assistant/device work, and checkpoints the
  resulting workspace.

Authenticated Settings provider changes reuse that ownership split without
adding mailbox work. Web commits the provider preference to Postgres, then sends
the payloadless `runtime_wake_requested` Temporal signal only when the effective
provider changed. The per-user workflow coalesces duplicate wakes as one
boolean and invokes its existing Cloudflare processing adapter even when Web
reconciliation facts are idle. Blocked facts discard the wake; accepted
processing clears it only when no newer wake arrived during that call. A warm
invocation compares its invocation provider with the Web-owned provider fact
returned by its existing mailbox fetch, including empty and usage-denied fetches.
A mismatch stops further wakes, checkpoints the dirty workspace and ends the
invocation. Its ending drives Cloudflare release; final release wakes Temporal
to admit a fresh invocation.
When the package invocation settles, Cloudflare closes runtime-wake admission
and drains the coalesced signal in the same synchronous turn. An already
accepted wake becomes a positive immediate-recheck edge; a later wake
is rejected for the existing outer reconciliation owner.
A failed best-effort signal
leaves the durable preference intact; the next invocation or mailbox fetch
recovers it. The fetch and acknowledged in-invocation provider updates set the
existing handoff flag; provider entry checks that flag without a separate
configuration request. This is lifecycle consistency, not input admission or
target/audience authorization. Handoff preserves accepted work for retry.
An empty wake fetches the same provider fact so Settings-only changes still
hand off. Web returns semantic usage denial as an empty successful mailbox
response after denial bookkeeping; authentication and inactive access still
fail. Mailbox access and usage-denial bookkeeping remain
Web-owned and independent of the invocation's provider. The signal carries no
provider value or credential, and `runtime_recheck_requested` remains a
facts-read-only signal for its existing callers.

For admitted Linq and Telegram appends, Web starts its existing payloadless direct wake when
its authorized Temporal signal request begins. The appending transaction proves
member/participant access and workspace admission. Its known checkpoint skips
post-commit database rediscovery; the signal still checks exact mailbox ownership
and cancellation. Callers without append facts retain workspace admission.
Current mailbox-fetch, new-session, and effect gates remain authoritative. The hint
uses the same callback whether checkpoint facts were supplied or reread;
provider and cache availability do not separately gate the wake. It
overlaps acknowledgement, while webhook success still waits for Temporal. A
failed acknowledgement keeps the provider retry path; durable mailbox input and
consumption evidence continue to suppress duplicate replies. No payload is pushed
into the hint and no new queue, cache, or retry owner is introduced.

Assistant Ask reuses that same ownership split. Web resolves the target and
return authority, then appends paired encrypted `assistant.ask.requested` and
`assistant.ask.completed` mailbox items. After each append, Web first signals
Temporal and then starts the existing payloadless direct `ensure-processing`
latency hint; the hint may make one deadline-bounded retry after an explicit
`retry_later`, but has no durable authority. The group runtime may
answer one request in a separate read-only one-shot Codex child while its
resident foreground assistant continues to own writes and sends. The mailbox
remains the only durable queue and operation state; Cloudflare gains no second
container, Durable Object state, scheduler, or workflow for this lane.

The final seam is:

```text
append encrypted mailbox item or upsert device-sync dirty state
signal Temporal hosted orchestration
restore hosted workspace
import mailbox prefix into local runtime state and stage AssistantInputEvent rows
pull pending device-sync dirty rows
for Linq input with link parts, attachment-bearing non-email input, and direct raw email, run best-effort local inbox projection plus audio/video transcript enrichment without checkpointing it
run local runtime work until idle or budget
while dirty and before the idle floor, service fresh foreground input, the
  exact safe Assistant Ask shapes, and only replay-safe phone-call-result,
  usage-referral-reward, legacy `aask_done_*`, or current `aask_private_*`
  private Assistant Ask notifications
  without publishing a snapshot; other wakes do not shorten the floor
at the idle floor, or on shutdown, checkpoint final dirty runtime state with
  checkpoint reason idle_shutdown; commit
  the valid workspace-CAS snapshot even when web observes newer conversation input
for an otherwise-unserviced runtime wake, compare the invocation provider with
  the live Web-owned preference; on mismatch, checkpoint immediately and request
  a fresh invocation before another provider turn
if the default-mode runtime remains live, import that ahead input immediately;
  during retention-only work or shutdown, leave the durable mailbox row for
  web/Temporal reconciliation
project redacted status/logs
```

Hosted execution is a thin containerized runner over the same local runtime
input spine used by local automation:

```text
source adapter -> AssistantInputEvent -> AssistantInputSource -> scanner / active turn -> accepted-input journal -> Codex
```

### Resident Codex And Detached Enrichment Boundary

The container's SIGTERM handler owns graceful drain: finish the active reply,
checkpoint, then exit. Codex's detached-process cleanup defers to an existing
signal owner and remains armed for actual parent exit. Without a shutdown
owner, the same helper cleans only its owned process group and forwards the
termination signal; multiple Codex cleanup listeners are not shutdown owners.

The container owns one resident Codex App Server and keeps it warm across
ordinary turns while one restored workspace remains active. Turn completion,
invocation completion, and invocation-scoped credential rotation do not by
themselves replace it. Before any restore path validates, replaces, clears, or
sanitizes Codex home, the runtime synchronously stops the exact process so a
fresh process can rebuild private indexes against the restored home. An explicit
workspace invocation abort or preemption is also a stop boundary: the container
interrupts the active background-work boundary and synchronously stops the exact
owned App Server before it releases the job slot for another invocation. A stop
failure at the pre-restore boundary fails that invocation before restore starts;
any later invocation must pass the same stop gate before it can prepare or run
the workspace.

After restore and final Codex config/auth preparation, only the first fresh
auto-reply-enabled conversation candidate staged during the pre-pass may decide
speculative process initialization. Linq and Telegram may admit process-only
initialization while remaining mailbox projection and bookkeeping continue;
email, self-authored Linq, bootstrap, system, maintenance, replay, and
active-turn imports do not. Speculation starts no thread or turn and never
replaces a healthy claimable resident with another launch identity. Before snapshot
construction or invocation release, the runtime disables and joins this
asynchronous admission and cancels its exact pending process handle.

Detached MultiAgent V2 work does not become a process-memory queue. Before the
root reply, Murph retains a durable accepted input, canonical fact, or raw
source and gives each child its exact source words, ids, or refs. The injected
opening instructions or a loaded skill may assign one independent canonical
record family per child, with every write
idempotently attributable to that source. A terminal lifecycle receipt remains
advisory; canonical readback is completion proof. If the member needs the result
in the current reply, the root keeps the work and uses normal progress updates.
If the root replies while a child is still generating, every later ordinary
inbound root turn checks again for completion. It incorporates a newly
completed relevant result at most once; use, failure, cancellation, or loss of
relevance ends that child's rechecks. Otherwise it replies without waiting and
checks the unfinished child again on the next ordinary inbound turn. Scheduled
automation, maintenance, system-notification, and output-only turns never
perform this recheck. The recheck uses Codex's native parent-thread completion
context rather than `wait_agent` and creates no queue, wake, or automatic
follow-up.

Hosted configuration admits one root plus at most three concurrent children
per session. Independent roots may retain their own children inside the same
resident App Server. Every child must be a one-shot leaf with one bounded
family: no root/child interaction, child reuse, nested child, or background
terminal is supported. At the workspace snapshot boundary, the runtime waits
for every exact resident child and checks every touched root and child for
background terminals before archive construction may proceed. The lifecycle
owner retains the complete child set for each root until that boundary clears,
so one sibling's completion cannot evict another. A routine checkpoint wake
cancels only that wait and keeps the process plus all resident lifecycle
evidence warm for the later boundary. A timeout or unsupported lifecycle stops
the exact process and fails the boundary closed. Explicit invocation
abort/preemption cancels the wait and enters the synchronous exact-process stop
path above.

The hosted adapter is the mailbox importer. It decodes a conversation mailbox
row into a bounded `AssistantInputEvent`, stages it in local runtime state,
marks the active invocation dirty, and checkpoints that dirty state only at the
runtime-owned idle-floor—or last-chance shutdown—`idle_shutdown` checkpoint.
When replacement observes an inactive runtime fence, the `UserRunner` checks
the durable current snapshot-upload session before clearing that fence. An
exact attempt-and-generation match gets a one-second retry only while its
runtime-owned heartbeat is less than 10 seconds old and no completion marker is
present. The snapshot-session handshake has one six-second total deadline; the
runtime starts its first heartbeat immediately after that response, then keeps
serialized heartbeat attempts on a two-second start-to-start cadence for the
full publication. This leaves the two-second heartbeat request inside the
10-second stale boundary. A successful foreground preemption bypasses handoff
preservation and stops heartbeat liveness before detached session cleanup.
For a v2 or absent baseline, the snapshot bridge carries its existing snapshot
reference with the expected workspace version into session start. The Worker
validates the active fence and reference namespace, then persists the reference
in the upload session's existing replaced-snapshot field before upload. Explicit
null means no prior blob; an omitted field preserves the completion-time Web read
for old containers and legacy snapshot formats. This avoids one Web read on the
current path while retaining the cleanup obligation if a successful checkpoint
response is lost. Remove the omitted-field fallback only after old producers and
legacy baseline formats have drained; the old Worker ignores the additive start
field and continues its existing read.
If `/complete` loses its response at the transport boundary, the runtime replays
that exact completion request at most once under the original heartbeat,
stored write-fence headers, and remaining commit timeout; non-OK HTTP responses
and parse/validation failures are terminal. A queued runtime wake does not veto
this exact replay because the original publication was already
non-interruptible; the wake remains available after the canonical result. After
Web accepts the checkpoint,
the runtime stops heartbeating and best-effort records completion; a failed
marker falls back to stale-heartbeat expiry. Absent, mismatched, completed, or
stale sessions do not delay replacement. This
bridges the shutdown publication race without imposing a fixed snapshot
deadline or turning the much longer orphan-cleanup lifetime into startup
liveness. A dead runtime can defer replacement for the 10-second liveness
window plus at most one additional retry interval (one second) after its final
heartbeat.
Plain-text Linq plus
attachment-free Telegram and WhatsApp input does not initialize or import inbox
projection. Linq input with link parts retains the existing projection path.
Direct email retains raw-message projection because its staged preview is
bounded; group-routed email remains intentionally raw-free.
Attachment-bearing non-email input may run best-effort inbox projection while
the decoded wake is still in memory so local attachment artifacts can help the
same invocation, but hosted runtime must not take a separate workspace
checkpoint just to persist projection/cache cleanup.
Failed projection is not durably retried by hosted runtime unless a future
executor adds enough typed remote projection reference data to reconstruct the
work without raw payload duplication. Inbox capture state, raw attachment
paths, and audio/video transcript state remain useful projections for search,
display, attachment evidence, and debugging, but hosted callers must not stage
hidden runtime-only inbox rows to make Codex admission succeed.
Invocation-local Worker routes such as artifact writes, browser-vault replica
writes, provider effects, and mailbox payload decode authorize the current
runner by runtime-kind write-fence identity (`attemptId`, `generation`, and
`userId`). The transport still carries the generation in the historical
`leaseGeneration` header until the 2026-05-25 compatibility deletion.
Artifact objects are addressed by their content hash, so retrying the same PUT is
replay-safe. The Worker classifies transport failures and HTTP 408, 429, and 5xx
responses as retryable; a hosted device-sync import preserves that classification
for its existing job backoff owner. Authority/header failures and other HTTP
responses remain terminal, and artifact transport does not own an independent
retry loop.
External provider egress must not send exact runtime authority headers to
third-party provider origins. Runtime provider fetches instead carry the
bound-user header plus a short-lived opaque provider-egress token from the
active invocation lease to the Worker egress authorizer. UserRunner stores only
the token hash on the active write fence. The Worker validates the token against
that hash, injects the Worker-owned provider credential on success, and strips
the provider-egress token before forwarding upstream.
Native child-process provider egress for OpenAI, Mapbox,
`murph_data_api`, and `workers_ai_transcribe` uses a signed Murph provider
credential in the provider's native credential slot instead of the
injected-credential sentinel. That credential identifies provider kind, hosted
user, and runner container name. It does not authorize egress by itself: the
Worker verifies the signature, asks UserRunner whether the same runner has an
active runtime for that user/provider, then injects the Worker-owned credential
only after the provider request policy passes. Missing runner state, missing
active runtime, wrong runner, wrong user, wrong provider, missing signing
config, or validator failure all fail closed without provider secret
injection. `ctx.containerId` and RunnerContainer active-user recovery are not
provider-egress authority.
Codex-native managed OpenAI standalone search uses that same boundary with one
additional exact operation: `POST /v1/alpha/search`. The Worker rejects every
other OpenAI search method or path, validates the signed OpenAI provider
credential against the active user and runner, strips caller and runtime
authority headers, and injects the Worker-owned OpenAI credential only after
authorization succeeds.
The pinned Codex release has a test-only, version-bound route-disposition
inventory whose authoritative review input is the upstream
`codex-rs/codex-api/src` tree. Required Linux CI resolves the version-derived
OpenAI tag and verifies its exact commit, which pins that source tree, so stale
provenance cannot pass after a pin change. Offline tests scan the installed
native artifact for conservative `/v1/**` plus separated provider-relative
candidates, require every discovered candidate to be explicitly classified,
corroborate enabled source-owned Codex paths, and run a real App Server
web-search turn through the production Worker interceptor. The inventory never
generates or widens the Worker policy: a new source identity or binary candidate
fails closed until its origin, method, transport, hosted reachability, and
production policy are reviewed.
Runtime-controlled delivery/control provider integrations such as Linq and
Telegram still use provider-egress token proof when exact runtime
authority headers are absent. There is no tokenless active-user-fence provider
authorization path. Runner container names remain lifecycle/routing handles,
not provider-egress authority outside the explicit signed provider credential
identity checked by UserRunner.
Hosted-local may rewrite loopback provider bases to the configured
`HOSTED_EXECUTION_RUNNER_HOST_ALIAS` so Linux runner containers can reach host
stubs through the Docker bridge. The provider-fetch allowlist may accept HTTP
for that exact alias only when hosted-local markers are present and the alias is
a local/test host or private IPv4 address; arbitrary HTTP provider base URLs
must still fail closed.
Hosted-local direct-R2 MinIO keeps host control checks on loopback but publishes
the Docker-facing sidecar port on a container-reachable bind address, because
runner containers reach the sidecar through their host alias rather than the
host process loopback socket.
`workspaceVersion` is the workspace checkpoint compare-and-swap guard and must
stay on the checkpoint path rather than becoming generic side-effect
authorization.
Package-owned hosted checkpoint bridges must validate the current lease's
`attemptId`, `leaseGeneration`, `userId`, and `workspaceVersion` against the
checkpoint request before snapshot creation, direct snapshot upload, and web
checkpoint publication.
Legacy active-invocation heartbeat and container-stopped methods are inert
compatibility shims, not lifecycle policy, and must be deleted after
2026-05-25. Live lifecycle control is the runtime write fence plus explicit
execution cleanup.

### Vault-Share Direct Read and Cutover

`apps/web` is the authority and read owner for hosted group shares. The existing
`HostedVaultShare` row carries one nullable encrypted replacement-snapshot
column; there is no second table, destination mailbox delivery, local projection
store, generation document, or cleanup queue. Non-device health projection
delivery encrypts the complete bounded record set under the destination
member's existing secure-box root and conditionally replaces the ciphertext on
the exact active share id and scope. An encrypted empty set means observed but
missing; `null` means no snapshot has been supplied. Revoke and regrant clear
the column in the same authority transaction, and regrant rotates the share id,
so a stale producer cannot update a later grant generation.
Explicit reaffirmation of a recent-date permission also rotates the share id
and clears a materialized snapshot in that transaction. The new consent decision
therefore becomes `pending` immediately and can never reuse records assembled
under an older recent-date window; current-state, email, and device-status grants
remain idempotent.

The grantor's personal runtime offers this replacement projection only after its
source state crosses the existing successful checkpoint boundary. A pending
mailbox prefix may wait behind an in-flight projection only when the same
bounded response proves every fetched lane reaches its lane-wide high-water and
every visible item is a system-lane `device-sync.wake`. This includes dirty,
connection, disconnect, manual-reconcile, and scheduled-reconcile maintenance;
none is human conversation work. A full page whose high-water lies beyond its
visible suffix is incomplete and remains foreground work because later rows are
not yet classified. A completely empty response that proves every fetched lane
is caught up is consumed without preempting projection or scheduling another
assistant pass when no local state mutation, ready image completion, or owner
handoff requires service; otherwise repeated notifications can starve
checkpoint-backed completion. A conversation row, another system kind, an incomplete or
uninspectable prefix, or a failed classification fetch remains foreground. A successful classification prefetch is reused by the foreground
import instead of fetched a second time. An invocation that exhausts its mailbox
budget returns the existing durable continuation before making another
projection offer. Once graceful shutdown is observed, the retiring runtime
neither starts nor re-enters projection or mailbox import; it returns an
immediate `mailbox` wake so the existing replacement-runtime reconciliation owns
the durable row. The dedicated system-mailbox device lane uses the same durable
ordering: successful checkpoint, one wake-raced projection opportunity, then
browser publication and dirty acknowledgement. A foreground wake during that
opportunity retains the recording item and yields without acknowledging it. A
projection error is likewise nonterminal for that existing recording or dirty
acknowledgement owner: it reuses the bounded device-sync continuation while the
already-committed personal import and conversation path remain available.

Each replacement request carries the committed grantor workspace version that
produced its complete snapshot. One invocation-owned task resolves active scopes,
restores that committed checkpoint into private scratch through the existing
snapshot port, and captures its selected scopes in a worker thread. Background
restores obtain fresh restore authorization instead of reusing launch preparation
for a potentially different snapshot. The reader never touches the live vault;
its scratch view is removed after the thread exits. Foreground conversation wakes
release the wait immediately without canceling scope lookup, capture, or delivery.
The invocation starts no second projection while that task remains active.
Shutdown and exact host abort stop further work, terminate an active capture
thread, and drain an active forwarded Web request to its terminal boundary before
runner release. Those owner-ending conditions prevent every undispatched scope,
including the first, from starting. A partial offer reports preempted and retains
the existing dirty or recording continuation; a later opportunity retries with a
fresh stop state. No projection work outlives the invocation owner. A marked
actual-Web failure received before its effect deadline is a terminal disposition for that scope only when Web has
classified an explicitly typed missing destination ingress-root envelope. The
same sequential owner continues the healthy captured suffix, aggregates the
attempt as failed, and therefore retains the existing dirty or recording
continuation. Unknown crypto/provider, access-query, database, or transaction
errors use the ordinary delivery-failed response and stop current destination
fanout plus the undispatched scope suffix. Deadline exhaustion, an unmarked proxy
response, transport loss, or an owner-ending condition likewise stops the suffix.
The existing `Hosted vault-share projection offer failed; continuing wake.`
warning may include one optional `vaultShareOfferFailureReason` from the captured
offer: `serialized_projection_too_large` for the existing serialized size gate,
`delivery_exception` for its existing delivery catch (including response-contract
errors), or `scope_failed` when explicit scope failures determine the aggregate
error. A later size-gate or delivery exception takes precedence over an earlier
scope failure; preemption and other non-error outcomes carry no reason. Earlier
discovery, restore, or capture failures omit this offer-specific field. It adds
only fixed literals to that warning, without payload or error details or changes
to delivery, continuation, or warning count and severity.
Web performs
encryption before taking a short `hosted_workspace` row lock, then replaces the
exact active share generation only when the locked version still matches. The
workspace lock serializes the final replacement with checkpoint CAS: an older
request either commits before the newer checkpoint or becomes a no-op after it.
The runtime also creates one absolute effect deadline for each delivery and
forwards it unchanged through the proxy to Web. Web stops admitting destination
replacements at that deadline. Transport receives only a fixed settlement
margin, and the proxy marks a response as authoritative only after receiving the
actual Web response; an unmarked proxy-local response or transport loss retains
invocation ownership until the absolute settlement boundary.
The replacement transaction rechecks the same absolute deadline and caller
cancellation after admission and after each authority-lock boundary, before
issuing the snapshot update. Waiting or retrying transaction admission cannot
renew write authority. Failures still retain the existing retry obligation;
operator diagnostics preserve the underlying redacted error together with
deadline-expired and caller-canceled flags, while the response remains generic.
No projection watermark is stored on the share, and the group runtime is not
woken; its next ordinary read continues to query the current Web-owned
replacement snapshot.

`murph.group_data action="read_shared"` accepts one to three unique exact selectable
projection scopes. The signed Web handler captures the current group roster and
exact active grants, decrypts only the captured encrypted snapshots, and returns
every current member with every requested scope. Each result is explicitly
`not_granted`, `granted` plus `pending`, `granted` plus `missing`, or
`available`; a real zero remains available. `pending` is limited to an active
readable grant whose first snapshot is still null. An encrypted empty snapshot
is `missing`, as is a grant withheld by current access. Profile labels require
their separate granted snapshot. Authority, decryption, parse, and bound
failures return typed unavailability without shared records or identity-bearing
infrastructure fields.

Ordinary shared reads may additionally request one to twenty-one unique
`freshness` scope/date pairs for daily wearable metrics already in that read.
Every model-visible schema exposing `freshness` derives its
`projectionScopeKey` enum from the public
`HOSTED_VAULT_SHARE_DAILY_METRIC_PROJECTION_SPECS` catalog's `metric-series`
entries, matching the existing freshness parser and handler domain. Each pair
must also name a scope in the request's `projectionScopes` and a real calendar
date; duplicates and the existing bounds remain enforced. Nonwearable context,
such as `time-zone.v0`, remains readable through ordinary `projectionScopes`
without a freshness entry for that scope. This advertised constraint does not
change runtime acceptance, semantic diagnostics, authorization, or refresh work.

Web filters the recent reconcile dates independently, so older or future requested
dates cannot suppress recovery of eligible missing dates. Missing granted dates
in that recent window cause Web to recheck the
exact member/scope grants, current membership, active access and health consent,
then request existing personal manual-reconcile wakes. This does not force a
watch upload. Connection selection is capped at 32, with four concurrent wake
requests, and uses a five-minute identity bucket fenced to the connection
incarnation. Oversized or ineligible requests report refresh unavailability.
All returned health values still come from a new ordinary consent-aware read.
No private connection metadata is added to the result.

The optional result `freshness.checkedAt` records the shared-data read time,
not an upstream upload or completed provider refresh. `refreshStatus=requested`
means a wake was accepted; `not_needed` means no granted requested date was
missing; `unavailable` means the refresh could not be confirmed. The runtime
requests sync once per tool call, then performs ordinary reads at fifteen-second
intervals while recoverable requested dates remain missing: up to fifteen seconds in a
foreground turn and five minutes in a scheduled group turn, subject to the
invocation's cancellation signal and existing transport deadlines. Every reread
uses current authority. Older producers rejecting the additive request receive
one ordinary-read fallback, marked refresh-unavailable without claiming a sync.
Read-only detached schemas and group email reads do not expose freshness.
The runtime also rejects freshness unless its trusted caller explicitly enables
it; ordinary email reads and detached consultations retain read-only readers.

Recovery derives missing scope/date/source cells from public wearable source tags
already present in the granted snapshot. Another wearable or a manual record cannot
cover that source's gap. Manual and Murph records create no wearable expectation;
legacy unsourced snapshots retain date-only checks. No unseen source is inferred.
A same-source record in the seven preceding calendar days means `recent_reporting`.
Only a current UTC-day check of an older grant with no such records means
`no_recent_reporting`; historical or future absence without positive preceding
evidence is `unknown_history`, as are pending, new, and legacy grants without
sufficient age evidence. The model adapter uses the returned check timestamp.
This is evidence of shared reporting only, never a device-connection diagnosis.
The runtime waits only for refreshable recent or unknown gaps; historical-only
gaps never extend polling. Established nonreporters do not
extend the wait after those gaps resolve. Web still makes its single bounded
sync request for eligible missing sources, so returning contributors can recover.
The assistant adapter adds these derived `reportingGaps` to each dated projection
only for freshness requests. It introduces no Web transport field or history store.

Scheduled missing-sleep replies include available results and the actual shared
check time in the known schedule timezone. Only a missing current sleep date with
recent reporting evidence and explicit evidence of usual arrival after the cutoff may
trigger a thirty-minute delay offer. Recent shared history or completed polling alone
does not establish late arrival. Unknown or
long-absent reporters alone do not justify moving the group schedule. Only an authorized affirmative reply changes the
existing automation through canonical inspect and versioned patch; timezone,
recurrence, content and destination remain owned by that automation.

The Web response is complete. For the model boundary, the assistant-engine
adapter keys every retained projection by its exact scope and collapses the
grant/data pair to `not_granted`, `pending`, `missing`, or `available`.
All source-tagged record arrays remain intact; `workouts.v0` additionally
hoists repeated day, kind, time-semantics, and completion-watermark fields while
retaining each workout item's source tag. Group email reads use this same model
adapter, so they cannot silently collapse a source that the ordinary group tool
would preserve. The model-result ceiling composes the shared 320 KiB maximum
serialized projection with the maximum three-scope request and the bounded
member-identity envelope, including worst-case JSON escaping. One complete
legal member therefore always fits before roster compaction begins. If whole
member rows still exceed that composed limit, the adapter returns
`status="partial"` with every omitted current membership named in
`omittedParticipantIds`. It never truncates a member row, treats an omitted
member as departed, or alters stored or Web-returned truth.

`device-sync-status.v0` is explicit consent only. When that exact grant is in
the captured authority set, Web derives the result live from its bounded device
state. It returns only public source labels, coarse connection state, status
observation times, and the honestly named connection-wide sync-job completion
time. It excludes connection, account, device, and provider identifiers,
credentials, provider payloads and errors, raw health values, and private
diagnostics. Connected sources meeting the existing source-stall or recovery-notice
silence policy are reported as `needs-attention`, without changing stored source
status or exposing arrival timestamps. A subsequent receipt clears that derived
attention state. A source whose sign-in can no longer be refreshed is reported
as `needs-reconnect`, matching the member's own connection screen; other source
errors stay `needs-attention`. A connection sync-job time is not evidence that a health record or
challenge metric arrived. Device data is never produced by the grantor runtime
or stored in the share snapshot column. Duplicate public labels select one
complete observation from the latest connection `connectedAt` and source
`lastSeenAt` generation; fields from different generations are never combined.

Reported Deep and REM sleep rows for the member's current local date are
available immediately. The producer still rejects rows dated after the
member-local current date, but it does not attach a calendar-only provisional
flag to a reported value. When a user explicitly asks whether shared data is
visible now, yet, or after a source change, the group-authorized answer model
must invoke one fresh exact-scope `read_shared` call before answering instead
of relying on earlier tool output, conversation context, or connection
timestamps. For a private group consultation, the private root still only
admits `ask`; the detached joined-group child owns this read and returns the
bounded answer through the existing durable completion path.

The runtime's shared reader is a synchronous no-I/O adapter. Constructing it,
starting or resuming App Server, and admitting foreground, scheduled,
notification, or detached read-only model work adds no group, grant, snapshot,
device, projection, configuration, or attribution read before the model starts;
existing accepted-input and route-binding work is unchanged. Web reads occur
inside the adapter's request method after the model invokes `read_shared`.
No roster or authority snapshot is preloaded into scheduled context.

Interactive Linq and Telegram group turns are room-scoped for batching while
participant authority remains message-scoped. The importer derives blinded
`actorId` from the same trimmed sender value stored for per-message prompt
attribution, but an authenticated non-direct exact-successor burst may batch
and steer across actor and native reply-anchor changes when its room, account,
delivery route, audience, projection readiness, reaction rules, and 50-input
bound remain stable. Telegram supplies sender evidence only on route-authorized
non-direct inbound whose webhook-authenticated user id already resolved to
exactly one active linked member, so anonymous administrators, `sender_chat`
messages, bots, and unlinked senders stay unattributed. Every admitted message
keeps its own opaque accepted-message ref and reply context. A participant
effect reloads that exact accepted input and derives provider sender evidence;
the compound turn's actor is never participant authority.

The accepted-message participant wire is an expand/contract rollout. Deploy
Web first: its phone-call endpoint accepts the new `groupRequester` evidence
and the legacy `inboundMailboxItemIds` fallback, and its group-tool parser
accepts the new `participant` evidence and the legacy `selfOptOut` fallback.
Both legacy fallbacks revalidate their existing server-owned evidence and exist
only at this runner-facing compatibility boundary. Then deploy the Worker and
runner; new runners send only exact accepted-message participant evidence.
Roll back runner/Worker before Web. Remove the legacy fields only after all
warm old runners have drained and deployed smoke proves the new runner bundle.

Telegram sender evidence is additive on the wire: `linqSenderHandles` keeps its
existing meaning and `telegramSenderHandles` is a separate optional field, so a
new runner against an older Web degrades only the not-yet-supported Telegram
field and never disturbs established iMessage attribution.

Persisted Telegram sender metadata is a runner rollback floor. The strict
Telegram input-source schema in a preceding runner does not recognize
`senderHandle` or `senderUsername`, so the first checkpointed workspace snapshot
containing an attributed Telegram group input cannot be read back by that older
runner for replay, projection update, or pending-input recovery. Those keys are
therefore written only when an authoritative route-authorized group sender
exists, leaving direct threads and unattributable group inbound byte-identical
to the previous shape. Below that floor the recovery posture is a forward fix or
an explicit offline migration, not a dual reader. The raw Telegram id and
optional username follow the existing encrypted assistant-input residue
retention and snapshot policy.

Interactive `read_shared` requests may carry only bounded, deduplicated
route-authorized sender handles from that operation scope, in the one field that
names the sending channel. Web matches `linqSenderHandles` against current
membership phone and verified-email blind indexes, and `telegramSenderHandles`
against the current membership Telegram-user blind index, all selected by the
same group query. Matching never crosses channels: a numeric Telegram user id
would otherwise normalize into a valid phone lookup key and could resolve to an
unrelated member. Populating both fields in one request fails closed at the
runtime, the parser, and the store. A handle is
returned only in the matching member's bounded `currentTurnHandles` array and
only when it resolves to exactly one current membership; that row also carries
its group-scoped `participantId`.
Scheduled, notification, and detached requests carry no handles. The runtime
drops overlong handles before transport, and the signed group-tool body limit
covers the declared worst-case JSON expansion for all 32 bounded inputs.

The assistant may join only an exact current prompt `Sender:` handle present in
one returned row. It never persists or renders handles. The model boundary
strips global member ids and legacy roster handles from every group-summary
action. This adds no state, pre-model work, standalone query, or decrypted
contact roster, and the legacy `read_current` request and response wire stay
unchanged.

Legacy `vault-share.delivery` and `vault-share.revoke` mailbox rows are
terminally skipped from their plaintext kind/route metadata before payload fetch
or decryption. They advance ordinary import bookkeeping but never recreate or
mutate a local share store. V2 archive restore excludes
`vault/derived/vault-share/**` and `vault/vault-share/**`; legacy bundle
materialization excludes the corresponding vault-relative subtrees. No
foreground cleanup pass or revoke wake is part of the boundary.

When a join or permission acceptance admits a grant generation whose snapshot
is null, including a recent-date generation refreshed by explicit
reaffirmation, Web appends one generation-stable
`runtime.maintenance-requested` mailbox row in the same transaction as the
grant. An append failure rolls back the grant. After commit, Web signals that
exact mailbox pointer alongside join-confirmation recovery, so either
best-effort signal can stall without starving the other. The shared scheduled
mailbox-handoff sweep also selects the unconsumed maintenance row, making a
failed first Temporal signal or a process stop after commit recoverable without
unrelated member activity. This adds no projection owner; the durable null
snapshot remains visible as `pending` until the member runtime materializes it.

The runtime does not mark that maintenance row handled when it first imports
the control wake. It retains a `vault-share.projection` post-checkpoint record,
runs the existing projection offer only after the source checkpoint, and removes
the mailbox obligation only when every current granted runtime-projectable
generation is materialized or revoked. This durable first pass uses the
`first-materialization` projection mode. Web must acknowledge that exact mode;
an old Web response that omits the acknowledgment fails before any private vault
read. Discovery selects only null-snapshot rows at the source and chooses a deterministic
page of complete exact-scope generations containing at most 25 active null
snapshots total. One pass therefore performs at most 25 private scope reads, 25
delivery requests, and 25 destination replacement transactions even at the
admitted maximum of 25 destinations across every known scope. The bounded
all-scope control read still admits at most 25 rows per finite known projection
scope, then resolves destination access with one set-based member query and at
most one bounded current-participant query.

First-materialization delivery reselects only active null rows and conditionally
replaces only an exact row whose snapshot remains null. Materialized rows cannot
enter its generation digest or be rewritten by a racing or redundant maintenance
pass. If a page made progress while more eligible page work remains, the existing
recording item continues after one second; if no page is deliverable because
remaining null work is inactive or unsupported, it uses the five-minute deferred
retry. Either future retry time lets foreground and independent system controls
proceed between pages. The ordinary abortable idle projection refresh omits this
mode and retains its existing all-active-scope behavior, with one optimization:
when a compatible runner advertises the projection-content-digest capability,
Web includes the common published source workspace version per returned scope
generation only when every active share in that generation already has a
snapshot at that same version. The runner may skip the delivery request only
after a fresh ordinary-mode capture when that Web-published version and its
portable local publication state's source version, generation token, and
content digest all match. Missing local state, a stale token, changed content,
mixed destination versions, or any null snapshot keeps the existing delivery
path, so first materialization, new grants, regrants, revocations, and refreshes
still publish.

A temporary loss of grantor runtime access also returns the acknowledged
first-materialization mode with only the opaque deferred-work bit and no scopes.
Web does not read grants or destinations in that branch, and the runtime performs
no private-vault read. A deferred-capability runner retains the same recording
item on its five-minute retry; an older runner receives the existing generic
retryable capability failure. After access returns, ordinary null-only discovery
resumes. If the grants were revoked during the inaccessible interval, the next
authoritative discovery returns no active work and the item terminates normally.
Generic idle refresh during grantor inactivity remains an empty terminal response
because it owns no accepted first-snapshot obligation.

Web returns a single fixed-width
`hasDeferredProjectionWork` bit when any approved null-snapshot generation is
temporarily omitted by destination access or runner capability; it exposes no
destination identity, count, or fan-out cardinality. The runtime may deliver
currently active scopes in the same offer, but retry timing follows whether that
bounded pass made progress. Missing ports, delivery races, and
projection errors retain that item on the existing one-minute retry. Projection
work has its own serialization key:
its FIFO and watermark remain ordered, while a not-yet-due projection retry
cannot block independent runtime controls such as account disconnect. The next
mailbox wake is always recomputed from the retained state after failure, so due
independent work runs without waiting for the projection delay. A crash, foreground
preemption, or partial multi-scope failure therefore cannot turn a pending share
into permanently consumed work.

Before reading a projection, the runtime receives one fixed-width opaque digest
of the active row generations for that exact scope. It returns the digest with
the offer, and Web re-derives it from the active destination set before writing.
A destination is active under the same participant-aware owner-or-current-
participant rule used by the live group runtime, never the owner-only query
approximation. Both active-scope discovery and delivery resolve that authority
with one bounded member query plus at most one bounded current-participant
query, with no per-destination reads. Exact-scope delivery admits at most the
existing 25 grantor destinations; all-scope discovery composes that limit with
the finite known projection registry and fails closed if the bound is exceeded.
A mismatch or mid-delivery access change returns a generic retryable failure
while any exact granted generation still has a null snapshot; after revocation
or materialization, absence remains the terminal ordinary `no-active-share`
result. A partial fan-out may replace currently active destinations, but one
access-change result keeps the obligation so the omitted approved destination
can complete after renewed access. Raw share IDs and destination cardinality
never cross into the member runtime. A projectable active scope without a digest
fails before any private vault read, and Web rejects a tokenless delivery as
retryable before resolving or replacing a share. The active-scope request also
declares exact deferred-work capability; while an older runner is draining, Web
turns deferred discovery into the same generic retryable failure instead of
letting that runner consume the row. The converged token- and deferred-capable
runner bundle, including first-materialization mode acknowledgment, is therefore
the hard rollback floor before Web promotion.

The `murph.hosted-vault-share-delivery-deferred.v1` info event retains
its route-level reason. A `replacement_no_active_share` event may additionally
include the first settled store `replacementDeferralReason`: `inactive_access`,
`source_workspace_changed`, or `conditional_update_not_applied`. The last value
does not distinguish a revoked grant from a first-materialization race already
completed by another writer. The store invokes its optional observer only after
the transaction settles and isolates observer exceptions. The route emits at
most one info event; the HTTP mapper suppresses the duplicate error log for this
expected retryable deferral. No identities, payloads, versions, error objects,
new queries, or response changes are added. Group the fixed reason fields in
natural production failures; a quiet window does not prove delivery recovery.

The rollout is consumer-first and reader-before-backfill. First deploy the
runtime/Worker parser, bounded first-materialization owner, retry consumer,
generation-token client, and mode acknowledgment check, then prove immediate
fleet convergence. Next deploy the complete Web release, including the
pending-aware reader, opaque generation fence, null-only bounded page selector,
consent copy, atomic admission, and reaffirmation writer. Capture one stable
cutoff only after both releases are live, then run the bounded recent-date
generation backfill under the production Web environment until its count-only
result reports no selected grantors. The configurable command fetches at most
101 candidate grantors and processes at most 100; each grantor transaction
rotates at most 25 pre-cutoff group health generations, including orphaned
pending rows whose original wake is absent, clears their snapshots, and appends
one durable maintenance row. Exact signaling
occurs after commit and its failure is recoverable from the row. Wait for that
maintenance backlog to drain before declaring the rollout complete. Reusing the
same cutoff makes the command idempotent and leaves current-state, email,
device-status, non-group, and newly created grants untouched. Once the complete
Web writer begins serving approvals, the pending-aware Web reader is the
rollback floor; rolling Web back would recreate false missing states for newly
admitted or refreshed generations even before the legacy backfill begins.

Recent daily and sleep projection owners derive the member's current civil date
from the validated vault timezone and admit only that date and the prior six
civil dates. Each available public source receives its own tagged record and
`date.source` key; up to eight sources therefore produce at most 56 complete
records without cross-source ranking or truncation. `workouts.v0` instead keeps
seven day records, tags each workout item, and retains its separate global
calendar-close semantics. It retains up to thirteen workouts per public source
per day across the same eight-source admission bound, while legacy unsourced
days retain the original thirteen-workout limit. Any per-source or source-count
overflow fails the complete projection closed, and the legal 104-item daily
maximum remains within the shared 320 KiB delivery and encrypted-snapshot
authority. The shared canonical activity-session read admits the complete 832
rows for the workout producer's eight-date source horizon and uses one extra
query row only to detect overflow; larger reads still fail closed. A missing or
invalid vault timezone fails the other civil-date
scopes closed. Public source identity is part of every existing
health scope, including active v0 grants; scope keys and grant/revoke controls
do not change, and each member-facing permission describes the source-aware
share in one short sentence.
Each source-tagged Deep or REM record separately carries that provider's
validated `recordedAt` timestamp or `null`; the record's synthetic UTC-midnight
`occurredAt` remains its civil-date identity and is never substituted for the
provider time.
Deploy the Cloudflare runtime bundle with that producer bound and the additive
`pending` parser/model status before Web emits `pending`, exact seven-day consent
copy, or fresh projection work. Deploy Web before any backfill clears a legacy
snapshot.

The source-tagged snapshot shape is a consumer-first rolling change. Deploy Web
first so its delivery parser, encrypted snapshot bound, direct reader, v1-to-v0
compatibility path, ordinary group tool, and group-email path accept and retain
the additive source fields, sleep-stage provider times, and larger complete
record sets. Then deploy the
Cloudflare Worker/runner producer with immediate convergence. During the bounded
window, new Web accepts old unsourced snapshots. Old Web must not receive a new
source-tagged snapshot because its closed parser would reject the additive
field. Roll back the producer before Web; after tagged snapshots are published,
the source-aware Web consumer is the rollback floor.

This protocol is a consumer-first hard cut:

1. Deploy Cloudflare Worker and runner with `container_rollout=immediate`.
   Prove fleet convergence, the zero-prestart-I/O boundary, direct-read parser,
   pre-payload legacy-row skip, and snapshot restore exclusions.
2. Apply the nullable snapshot-column migration, then deploy Web's encrypted
   replacement writer, direct `read_shared` handler, and live consent-gated
   device derivation. A new consumer against old Web fails closed as typed
   shared-data unavailability during this bounded interval. The universal
   new-group permission set omits `device-sync-status.v0`; challenge setup adds
   that scope explicitly and remains unavailable until Web supports it. No
   retry, legacy wire widening, or broader fallback is introduced. Remove the
   legacy permission-offer template compatibility field after Web convergence.
3. Once Web can write the new column or serve the direct read, the new
   Cloudflare consumer is the hard rollback floor. Disable the Web producer/read
   path and forward-fix; do not roll back to a consumer that restores or reads
   legacy local projections. No mailbox drain or local cleanup proof can lower
   this floor.

The later vault-share delivery contract is a producer-first hard cut. Deploy its
additive Cloudflare/runner source-workspace-version field, absolute effect
deadline, and authoritative-response marker with immediate container rollout;
prove fleet convergence before Web requires the fields and conditionally
replaces a share snapshot under the source workspace row lock. Old Web ignores
the additive request fields; new Web rejects an older runner's incomplete
delivery and leaves the existing device-sync continuation pending. After Web
deploys, the compatible runner is the rollback floor. Keep the
runner-first/Web-second window short because stale-writer rejection and the
shared effect deadline become authoritative only in the Web phase; do not
preserve a second wire version, retry owner, or projection watermark for rollout
convenience.

## Current Protocol

### Mailbox Fetch Member Projection

Web loads one fresh member projection per mailbox fetch and passes it explicitly
to the existing access, consent and read-first allowance owners. No projection
survives the request. Empty, consumed-replay and system-only batches still skip
AI usage evaluation. Conversation batches still read current usage periods;
denials are confirmed by the mutating allowance owner with a new member read.
Group owner/participant authority and Family sponsorship keep their canonical
readers. Read-only group allowance derives owner access from its supplied member
state rather than reloading the same container. The read-only allowance owner
uses ordinary reads without opening an interactive transaction: read-committed
BEGIN/COMMIT added no shared snapshot or locks. Caller-owned report transactions
remain intact. Denial confirmation, locking, and spend accounting are unchanged. The encrypted mailbox response and runtime contract are unchanged.

### Foreground Priority Rule

Fresh user conversation input has absolute priority over background hosted
runtime work. Device sync, provider cleanup, browser-vault refresh, system
maintenance, and idle checkpointing are idle-only lanes; they must not make a
user message wait for background work to finish.

When a system-mailbox invocation promotes to conversation work, qualification
uses the same bounded conversation/system prefetch as an ordinary foreground
pass. Import the conversation first, then reuse that response for the existing
pre-assistant system prefix. An established workspace must not make staged
input wait for a second system-only fetch; the importer's first-owner activation
refresh and stale-prefetch checks still apply.

When a foreground wake arrives before idle maintenance commits to a snapshot,
the maintenance lane must yield, abort, or reschedule. Once a direct-R2 snapshot
has been built and its workspace-version compare-and-swap is still valid, web
commits that snapshot and its requested wake projection even if it observes
newer durable conversation input. It returns `conversationInputAhead` so a
still-live default-mode runtime can import the row immediately after publication.
A retention-only runtime or a runtime already shutting down returns and leaves
the mailbox row to durable web/Temporal reconciliation. The runner must not
discard a valid uploaded
snapshot or create a second metadata-only shutdown snapshot. Assistant
admission, assistant automation, outbox intent creation, and reply delivery
remain independent of device-sync and other maintenance completion.
Once terminal reply delivery is durable, the foreground lane releases ownership;
it does not wait for provider cleanup or another exact automation inventory
scan. A conversation import that lands while foreground-owned maintenance is
in flight makes the existing foreground-work predicate true. Provider cleanup
observes that predicate every 25 ms during each HTTP delete and cancels only
that request; each delete also has a one-second budget. The drain awaits request
settlement and retains every unconfirmed id under the existing future cleanup
wake. Intentional interruption is deferral rather than a provider failure.
The shared maintenance signal is not cancelled by foreground input, so required
canonical state commits remain protected.

Freshly staged assistant input IDs already prove foreground work. Before that
lane starts, derive the immediate pending wake from the phase clock instead of
reading the pending index, automation state, and indexed event/terminal evidence
again. Still read the oldest occurrence among those exact current IDs to bound
causal Ask completion ordering. Explicit maintenance wake overrides take
precedence; without fresh IDs, pending discovery and recovery remain unchanged.

Foreground wake projection is read-only unless the foreground turn itself
committed a canonical write under `bank/automations`. That write arms an
immediate assistant maintenance wake, where exact cron reconciliation remains
owned. Ordinary post-delivery work does not rescan exact cron status. Pending
assistant-input probes also inspect only the existing index: a candidate in a
complete index keeps its immediate wake, while a missing or incomplete index
gets a bounded 30-second maintenance wake. Compaction and legacy backfill stay
in the maintenance lane rather than extending reply ownership.

After a bounded background automation pass, the live post-pass cron status is
the assistant cron owner's authoritative continuation. Inline delivery or a
deferred provider-cleanup drain may
consume the workspace wake that admitted the pass, but each path must carry the
independently recomputed cron candidate through the existing post-delivery
reconciliation wake. The later `idle_shutdown` snapshot therefore persists
remaining due or future canonical occurrences instead of treating successful
delivery or cleanup as authority to disarm them.

If an `inbox_media_retention` invocation is the active write-fenced child when
foreground/default work arrives, the runner preempts that exact child through
the existing container abort seam, clears the old fence by identity, and starts
foreground work. Retention remains recoverable through the workspace's projected
retention wake instead of becoming a second scheduler concern.
Retention does not preempt live work. When due retention meets a live or
unconfirmed owner in another mode, Cloudflare returns `retry_later` at that
owner's recheck horizon, the same horizon an accepted wake reports. The owner's
completion signal interrupts that Temporal wait, so retention starts once the
fence is free without polling it.
The same wake owns all receipt-anchored inbound message-content work: pending
input suppression and redaction, transcript redaction, media expiration, legacy
envelope migration, capture/parser/projection redaction, and their earliest
future deadline. An overdue pending-input pass runs before background input
selection as well as during idle maintenance, so restored content cannot begin a
reply after its deadline.
`system_mailbox` derives eligible kinds and runner routes from one shared policy
in `orchestration-control.ts`, with the existing exact-notification restrictions.
`classifyHostedSystemMailboxExecutionClass` defaults `assistantExecutionBlocked`
to false. Member actions, member preferences and clinical acquisition become
model-free only when that flag is true. Otherwise they retain default ownership,
including the conversation-prefetch check before a queued action can mutate the
vault. The runner passes its invocation flag through recovery, execution filters,
wake selection, import/checkpoint projections and post-checkpoint receipts.
Canonical use cases, ordered selection, checkpoint-before-outcome publication
and replay receipts remain unchanged. Clinical enrichment and meal-photo
estimation retain their model owner; capture/import can proceed without them.

Mailbox store helpers have no allowance authority: their optional flag defaults
to false. Reconciliation initially uses that default and broadens its frontier
only after the existing canonical gate reports AI denial. It still honors a
current runner model-free wake projection and searches beyond the imported
watermark for fresh independent rows. The progress monitor deliberately keeps
default ownership so imported heads dormant behind enrichment, or left pending
by an old runner, remain eligible for its existing usage-denial exemption.
Actual AI-allowed stalls and unimported aged rows remain alertable.

For a lone, fully imported game recap, the progress monitor allows a short
assistant retry recorded by a system-progress checkpoint after acceptance.
This covers the recap show's twenty-minute Flex budget and time for its
standard-tier attempt. Grace ends fifteen minutes after the checkpoint or
thirty minutes after acceptance, whichever comes first.

No wire field or processing mode changes. New Web with an old runner can admit
fresh work that the runner leaves pending. Once that runner publishes a current
empty model-free projection, imported rows stay dormant rather than repeatedly
relaunching. A checkpoint without a current projection retains the existing
legacy handled-prefix fallback; it needs a compatible runner checkpoint to
establish the stronger suppression evidence. Old Web with a new runner can
withhold a wake until another eligible invocation imports the work. Both orders,
including old warm containers, preserve AI blocking. Runner-first avoids
runner-side delay when release coordination permits. The normal merge deploys
Web first; then dispatch the compatible runner from main through manual
murph-cloud before relying on the full outcome. Merging alone does not ship it.
The private Temporal worker consumes existing frontier and wake facts, not raw
kinds or route mappings; no worker protocol change is required. Rolling back
either side can delay work again but grants no AI permission. Verify fresh and
restored edits plus handled/wake projections after both deploys.

Device, clinical, and Environment attempts belong to
the fenced workspace and use existing mailbox claims; the invocation's policy
still decides which families are allowed. Device and Environment work can start
without assistant preparation. A conversation or canonically due assistant
automation can upgrade that invocation while the same import continues. The default assistant and ordered controls remain
single-writer; ordinary replies neither cancel nor join independent imports. The
assistant phase has no inline device executor or turn-local dirty-ack buffer.
Device hints, restored timers, imports, activity scheduling, and exact
acknowledgments all use the workspace-owned mailbox path. Common durable effects
retain their existing delivery and shutdown behavior.

The runner drains ready ordered mailbox work in the same invocation. Adjacent ready
member edits already queued at the start of a pass share one workspace snapshot. The runner
applies them in queue order, checks for foreground work between edits, and
publishes up to four individual receipts concurrently after the snapshot commits.
The snapshot contains the exact outcomes. If publication stops partway, the
next runner can retry those receipts using their original identities. A fenced
progress update records the handled system sequence. On restore, it retires
covered member-action receipts from the saved copy. A failed receipt or a
blocked sequence instead requires a snapshot of the remaining work and retry
deadline. Other mailbox items keep their existing checkpoint boundaries.
Independent device and clinical imports keep their existing admission budgets.

After the dedicated system-mailbox lane checkpoints completed workspace work,
finishes projection, and records completion, it offers one additional bounded
system-prefix import before the final completion checkpoint. This placement
includes requests arriving during snapshot creation or cadence publication.
It uses the invocation's remaining mailbox budget and yields to foreground
wakes, abort, receipt capacity, and assistant deadlines. It does not execute
another device pass or change the original completion preparation's admission
authority. Existing retained-owner coverage retires only superseded schedules;
dirty, equal-cadence, manual, different-epoch, and unrelated connection requests
remain actionable. The final checkpoint persists both the imported prefix and
covered-hint removal before deferred import effects run, at most once. Final
progress and retry projection use the latest import. Input arriving after this
one read remains ordinary durable follow-up work. No polling loop, wire field,
or persisted schema changes.

Web revalidates the selected connection, provider, active epoch, and exact due
cadence inside the existing connection-locked scheduled append transaction,
after crypto preparation. A changed tuple is a benign `schedule_superseded`
skip with no mailbox insertion, signal record, or runtime handoff. Cadence
publication uses the same connection lock: an old candidate either commits
before publication and is eligible for the completion drain, or is rejected
after publication. Recovery remains eligible while its exact due tuple is current.

Scheduling preserves per-connection ordering and the imported-watermark-bounded
continuation projection used by handling. Invalid continuation authority cannot
advance the handled prefix, but it does not block an unrelated connection or
work family. Wake projection and preparation share runnable admission, including
immediate admission of eligible deferred dirty hints through a validated owner.
That wake does not change retained job retry deadlines. The shared coverage
projection supplies execution-covered hints and narrower idle-covered schedules;
dirty work requires execution and blocks idle retirement across it. Coverage
never grants continuation authority or bypasses invocation filters. Claimed
attempts publish completion through the workspace instead of projecting another
immediate wake. Restoring a newly fenced workspace releases stale in-process
claims through the existing pending state. A due mailbox item already owns
the restored device alarm. When none exists, a due workspace device timer enters
that same mailbox claim path; a future retry for another connection does not
suppress it. A device attempt that yields before service initialization keeps
its exact hint pending with the requested retry deadline; no-retry unavailable
results remain terminal. At the quiescent snapshot boundary, remaining mailbox
work and returned provider deadlines replace the consumed alarm, including
yields that have no acknowledgment effect. Clearing a due device carry requires
completed-work recording or a current device mailbox retry; unrelated checkpoint
publication preserves unconsumed device wakes and durable continuations.

Both assistant and model-free wake deadlines remain independently available.
Before a default pass hands a model-free frontier back to its execution owner,
it drains the existing bounded member-preferences preplanning stage. A later
independent settings update can itself project a due default wake; handing off
before that stage would repeatedly select default mode without advancing either
item. Applying settings does not acknowledge the earlier refresh or advance its
handled-through prefix. A disproved default projection is still checkpointed at
the final handoff so the next invocation can select the model-free owner.
Workspace metadata publication is serialized against the latest accepted version
and preserves locally staged canonical receipts. The publication owner starts
with the accepted restored workspace and its sanitized receipt references before
any importer can publish metadata. Explicitly disproved wake projections replace
the stale deadline, while canonical retention writes retain the selected assistant
predecessor until it is serviced. Full snapshots pause and join
owned mutations before capturing state; newly arrived conversation input can
withdraw that wait, leaving the actual child tracked until it exits. Only effects
covered by a successful snapshot may acknowledge exact device revisions. Already
committed Web updates remain authoritative, and interrupted attempts recover
through the durable mailbox and existing continuation contract.
After quiescence, full snapshots derive `systemMailboxProgressGeneration` from
the checkpoint request builder's latest accepted workspace and advance it only
for system progress not yet checkpointed.

Checkpoint redacted status independently publishes
`hostedMailboxSystemModelFreeWakeAt` (ISO timestamp or null) and
`hostedMailboxSystemModelFreeWakeVersion` (the successor workspace version).
The runtime filters pending items through `selectHostedModelFreeSystemMailboxItems`
before its existing wake selector runs. Future retries can have
`executionClass: null`; filtering the selected result would lose them. This
projection includes imported rows, retained device continuations and local
model-free timers. It does not change generic `nextWakeAt` selection or the
separate `nextDefaultProcessingWakeAt` assistant intent.

Import checkpoints, canonical runtime status publication, and quiescent idle
snapshots recompute the projection. The existing restored-progress gate also
publishes a missing or stale projection once for an otherwise idle usage-blocked
invocation when local progress is at least the canonical progress. Due model-free
work uses its normal completion checkpoint; unchanged later invocations need no
new snapshot.
The independent device completion callback
marks the workspace dirty and reaches those same publication owners; it does
not need a separate wake authority. Default-mode checkpoints also publish it:
imported device work can remain pending when assistant execution yields or a
model call fails. A failed device attempt retains its retry even when an older
due default-owned head wins the generic wake.

Web trusts the timestamp only at its matching workspace version. This binding
is required because older runners merge unknown redacted keys into later
checkpoints. A missing or stale projection uses the original handled-prefix
readiness lookup. A current null excludes already imported model-free rows; new
rows above the imported watermark remain independently eligible. Current future
deadlines enter the existing blocked retry timer, and due deadlines admit system
processing even when handled progress has already reached the Web high-water.
The checkpoint parser and store accept additive scalar keys without an allowlist
update. Ship the Web consumer before the runner producer; either pre-change
reader retains base behavior under skew. No Temporal command changes are needed.
Current conversation work and explicitly approved continuations retain
foreground priority. A default request behind `system_mailbox`, including
an authenticated Web-direct request, wakes the exact active child with the
requested default mode. An accepted wake retains that child's fence and lets
its runtime qualify actual conversation input before serving foreground in
place. Promotion consumes the conversation batch that qualified the handoff;
it must not reuse the invocation's earlier system-only import or depend on a
second wake/refetch. When independent completion races a wake, the waiter joins
its consumed notification and qualifies it before declaring completion; failure
retains an accepted notification for the existing recovery owner. If the exact
child has already settled, the existing inactive-fence path may start a replacement. A `system_mailbox` request behind an active
default owner sends a normal wake to that exact child, preserving its default
mode and fence. It sends no
requested mode handoff and never interrupts foreground work. Wake acceptance
is not import completion: durable mailbox and import receipts remain the
completion authority, including when an older warm child handles the wake.

An active assistant invocation prepares independent device work alongside its
assistant phase. Its existing watcher admits conversation input first, then one bounded
system page, including when the conversation-input budget is full. The device
pass uses the same restored workspace, fence, canonical write port, and receipt
history. It retains the existing 100-job pass ceiling and provider-specific job
bounds. Every running system pass retains the canonical-write receipt capacity
guard. A projected assistant deadline wakes the existing admission check;
canonical due assistant work can enter the same foreground loop as conversation
input while the import continues. The assistant execution policy still applies,
and empty wake hints do not grant authority. Pending checkpoint effects do not
block this admission. It does not run retention or activity-automation maintenance alongside
the model. New conversation arrivals can proceed while provider I/O is pending.
Ordinary replies do not cancel independent device work. Observing a real
conversation row opens an import-preparation yield window until provider start
or phase/pass completion, with a 30-second fail-open cap per new row;
repeated observations of that row do not reopen it.
The first load of the device maintenance module also waits for this window to
close, because evaluating the provider SDK occupies the runner event loop.
An interrupted wait retains the mailbox item for the usual device retry. Once
the module has started loading, sync passes share it. Downloads can overlap the
assistant, and import preparation waits for admission to close before processing
the same downloaded snapshot in the same job. Existing job yield,
lease, timeout, and shutdown checks still interrupt the wait.
Snapshot and workspace release boundaries stop admission and settle owned mutations.
Canonical commits already underway finish persistence or rollback before the
runner checkpoints or releases ownership; cancellation never detaches a mutator.

One completed device preparation waits for the existing durable checkpoint
before another preparation can run. This pending state only yields background
maintenance; it never changes a fresh conversation into a completion-only pass.
The existing recording item and exact dirty payload/revision acknowledgments
remain recovery authority. This accelerates usable observations during a turn; it does not guarantee unlimited progress
under traffic that indefinitely defers checkpointing. Query rebuilds use the
same cross-process canonical boundary through source scanning and publication,
so foreground queries see committed data rather than an in-flight rollback.

This adds no queue, scheduler,
feature-specific mode, persisted handoff state, or Environment-specific
promotion rule. An already-default-owned assistant queue head may reuse the
runtime's existing foreground phase inside a `system_mailbox` invocation,
preserving the generic assistant anti-starvation behavior without changing the
controller fence or persisting a mode switch.
After a qualified conversation promotion, foreground wake and idle-handoff
checks use the effective default mode rather than the immutable system-mode
invocation request. Repeated default wakes preserve the conversation quiet
window and checkpoint interruption. Provider-authority changes and actual
shutdown still require their existing checkpoint handoff.
System-owned checkpoint construction also listens for foreground wakes. A
non-system hint aborts construction before mailbox qualification; a qualified
batch enters the same warm foreground owner, while an empty hint retries the
dirty save. System-only hints do not interrupt it, and shutdown disables wake
cancellation so dirty progress can publish. Interrupted construction retains
dirty state and durability-gated effects. At exact notification preparation,
interruption restores the token-matched pre-dispatch state before foreground
admission, because no provider send has begun; the normal later checkpoint
persists that reset. Once snapshot publication is sent,
the existing acknowledgement boundary remains authoritative: adopt its result
before servicing the wake rather than abandoning a possibly committed version.
`assistantExecutionBlocked` remains a hard boundary: that invocation retains
the assistant wake for a later allowed foreground owner instead of promoting
it.

Web derives the generic `systemMailboxFrontier` from the exact first live row
after `hostedMailboxSystemHandledThroughSeq` by using the same shared
classifier. Environment's pending-row query remains owned by its product status
route and is not an orchestration-priority fact. Temporal stays generic: its
existing `model_free` branch requests `system_mailbox`, and the runtime decides
which exact handler the row requires.
`parseHostedWorkspaceInvocationRequest` is the single wire parser for this
request contract. Assistant-runtime and Cloudflare transport adapters must
delegate to that parser instead of reconstructing a partial request, because
silently omitting `processingMode` turns import-only work back into default
assistant work and defeats the ownership rule.
Runtime-fence liveness uses one container probe vocabulary: exact-active,
inactive, mismatched, or indeterminate. The probe only answers whether the
container still has the requested fence identity in flight. It does not own
completion or replacement policy: UserRunner maps inactive fences to one
controller-owned path that clears the stale fence by identity and starts a
replacement when command budget remains. Committed-progress recovery stays in
the accepted transport-failure path, where the invocation service owns that
context. Ambiguous or mismatched foreground ownership is preserved/retried.
Existing active fences that predate persisted container names resolve through
the legacy unversioned per-user container name for liveness probes; fresh
starts still use the current versioned container resolver.
For foreground/default work behind an `inbox_media_retention` fence, the
existing workspace-invocation abort seam is the sole preemption authority.
Foreground/default work behind `system_mailbox` instead wakes the exact child,
including for authenticated Web-direct requests. An accepted wake preserves
its ownership; assistant policy and actual conversation input remain the
runtime's admission boundary. A system-mailbox request may wake an
active default child but cannot preempt or downgrade it. A local exact-pointer abort enters the same inactive-fence
replacement path. The container registers the
exact attempt, lease generation, user, abort controller, and invocation result
before lifecycle-lock admission. Queued duplicate invokes therefore coalesce,
and an exact abort can cancel already-queued successors before runner dispatch.
While that abort is in flight, its exact operation remains the visible queue
head: liveness reports the same identity, wake fails closed, and no successor
can dispatch. The abort owner releases that token only after both the child
abort request and exact invocation cleanup settle. When the child reports
`accepted` or `queued`, it owns cancellation and settlement: the container keeps
the outer invocation transport alive so any already-admitted canonical write
can finish or fail before the exact operation and fence are released. A stale,
failed, or unavailable child abort instead cancels the outer transport and keeps
the existing fail-closed cleanup path. Runtime wake also fails closed until the
active invocation has reached its runner endpoint, and a child `absent` response
cannot override a still-registered local operation while child admission is in
flight. A pointerless wake is also rejected if a destroy request or observed
stop begins while its child RPC is pending, even when teardown settles before
the wake response. Conversely, a verified accepted pointerless wake publishes
its completion before returning so an already-running expiry preflight yields
instead of destroying that child. Failed fail-closed cleanup returns `failed`
and preserves the fence; the next exact wake re-enters the same abort-and-stop
owner instead of leaving that operation permanently active.
Explicit container destroy aborts every invocation registered before the
destroy call, including lifecycle-lock successors. New invocation admission
resumes only after the stop settles and those exact tokens are released, on a
fresh shell. A delayed abort for a released token rechecks the queue head and
cannot recycle that replacement shell. If explicit destroy fails, any retained
exact token becomes cleanup-retryable through the next exact wake rather than
remaining permanently aborted.
Priority preemption always sends the identity-checked abort first so any queued
exact background invocation is canceled before the fence is cleared; an
inactive result or queued matching abort is replacement-safe. Missing-pointer
abort delivery keeps an exact abort reservation visible while it owns the
container lifecycle and delivers the identity-checked abort. Control-plane
`stopped` status does not bypass that abort, and it is not settled-stop proof
while platform truth explicitly reports the shell running. A stale result
preserves the fence and retries. An accepted or queued result, or an ambiguous
delivery failure, recycles the old shell fail-closed before the container
returns `accepted`; only an observed stop or non-contradicted stopped status
allows the controller to clear the exact fence and start a replacement.

The foreground-priority rule does not weaken correctness checks. Wrong-user
authority, invalid auth, undecryptable mailbox payloads, stale leases, and
workspace checkpoint compare-and-swap conflicts still fail closed rather than
publishing partial or corrupt state.

### Assistant Ask Read Side Lane

For a current group speaker asking Murph to consult their own personal Murph,
the resident model infers from ordinary conversation whether the answer belongs
in the room or in the speaker's direct thread. It still supplies only the exact
accepted-message reference. If that audience is genuinely ambiguous, Web keeps
one ten-minute pointer for that group runtime and exact sender; Murph asks a
normal clarification with no prescribed reply form, and the speaker's later
natural answer resolves the pending original through its own exact message
reference. The pointer copies no question text and is removed by bounded hourly
expiry cleanup or account deletion. A group-bound request sends a deterministic
advance notice before Web admits any personal read; notice failure blocks the
request. A private request sends no group notice. Web remains the identity and
route authority, reloads the exact source, and prevents a replay from changing
the already-fixed result destination.

`murph.group_consult(action="ask")` is admitted only from a fresh authenticated private
input. The runtime first calls the paged `list_memberships` action with the
inventory-v2 query capability. Each returned membership carries its opaque row
id, safe existing title, Murph member count, and an independently available
live participant roster summary. The model may clarify naturally using safe
titles, real human participant counts, requester-authorized Contacts names,
masked phone hints, and generic email markers, but it passes only the exact
opaque `membershipId` returned in that conversation. It never exposes, invents,
edits, derives, or accepts that id from the member. The signed
`POST /api/internal/hosted-execution/assistant-asks/runtime` Web control owner
locks and revalidates the current `HostedGroupMember` row, signed requester,
synthetic group runtime, and route. Models never supply member, runtime,
mailbox, callback, session, or return-route ids. Web derives one stable request
identity, pins the origin, destination, membership
generation, and ten-minute expiry, appends one encrypted
`assistant.ask.requested` item, then signals the existing group runtime. Exact
retry reuses that item and cannot resolve a different target. Once Temporal
accepts that pointer-only signal, Web starts one payloadless, no-retry direct
ensure so an active runtime does not wait for its routine idle checkpoint.

The target runtime rechecks expiry, target identity, and the active write fence
before starting at most one detached read-only promise. Group/member asks keep
`executeReadOnlyAssistantAsk` and `murph-group-read`; authenticated
`operator_task` asks branch directly to one `executeOperatorDiagnostic` call.
Trusted runtime code supplies the bound workspace, including `.runtime`, and
only the hosted Codex `sessions/` directory as an optional second root. The
operator child uses `murph-operator-diagnostic-read`, always returns a concrete
diagnostic, and skips the member disclosure reviewer. The existing authenticated,
encrypted, expiring Ops completion owner receives the result.

Operator tasks keep Sol while selecting the generated hosted OpenAI provider,
including its environment credential, independently of the member's provider.
Runtime preparation registers that provider alongside alternate member providers.
Local subscription and recorder modes retain their configured OpenAI aliases;
operator turns never substitute the built-in OpenAI login provider for hosted
credential configuration. This applies to diagnostics and operator messages;
request authority, diagnostic permissions, and usage funding stay unchanged.

An executing operator diagnostic defers routine idle checkpoints until it settles
or reaches the admitted request expiry. Its existing controller aborts execution
at that deadline; the ordinary requeue and Web prepare path settles expired work.
Shutdown, owner handoff, fence loss, and workspace boundaries still drain the
owned child before snapshot or release. Attempts emit buffered
`assistant.pass_finished` logs with `executionKind: operator_diagnostic`, stage,
outcome, elapsed time, attempt count, and a classified error code, without raw
questions, answers, or errors. Ops and feedback readers derive expired queued or
running tasks as failed from Web-owned expiry, without mutating rows on reads.

Every child starts in an empty temporary directory with approval policy `never`,
no inherited model-run environment, and no write, network, project
configuration, effect, or delivery authority. Joined-group asks alone receive
`murph.group/read_shared`; member disclosure flows alone receive the separate
reviewer.

Further asks stay pending in the mailbox. The resident process remains the sole
model-authored canonical-content writer and sender, and foreground start,
steering, and delivery never await the child. A joined-group child also receives
the server-bound requester membership `participantId`; first-person references
map only to the `read_shared` member with that exact id. Display name, handle,
or member order cannot substitute, and the opaque id cannot appear in the
answer.

When an approved-effect continuation, joined-group request, accepted-input completion, closed
`member.action.requested`, or `clinical-records.sync-requested` reaches a dirty warm runtime, the mailbox prefetch may
import it before the routine idle checkpoint only when the entire fetched
prefix contains pre-checkpoint-safe system wakes, optionally alongside
queue-only `device-sync.wake` items. At least one eligible non-device wake must be
present; a device-only prefix remains checkpoint-gated. Ordered import retains
the device items in the existing system queue, while the foreground-causal
execution selector services only the eligible continuations. Clinical requests
stage pointers for the existing workspace worker. It claims one retrieval at a
time and checks for the next eligible run when the claim finishes. Generations
of the same run remain ordered through publication. A different run can start
while the preceding outcome awaits its checkpoint.
One shared import context revalidates the decoded request adapter shape
throughout that pre-checkpoint pass, including pre-assistant follow-up imports
and foreground reruns. A consented-member request remains checkpoint-gated;
every accepted-input completion is admitted without a completion-kind context.
Request import kicks the existing detached controller; completion import uses
the existing foreground-causal delivery path, and a member action uses its
existing provider-free foreground-causal service path. Foreground-safe import does
not itself advance the normal quiet checkpoint. Any unrelated system wake in
that prefix keeps the whole system prefix checkpoint-gated. If the blocked page
contains a clinical request, Ask or assistant notification, finishing the conversation import
requests the existing checkpoint immediately, before decoding that page. This
preserves Ask validity and timely notification service without admitting the
unsafe prefix early. Maintenance-only prefixes retain ordinary idle batching. Decoded consented-member deferrals
also request an early checkpoint after foreground completion. A progressed foreground-causal
pass re-enters the existing bounded pass loop after admitting any newly arrived
personal input first, so multiple safe items or a safe item imported during the
preceding pass drain before checkpoint. No progress, retryable failure,
cancellation, or mailbox-budget exhaustion stops the drain.

The same bounded pass admits only
`assistant.notification.requested:phone-call-result:*` and
`assistant.notification.requested:usage-referral-reward:*`, plus exact private
Assistant Ask completions under legacy `aask_done_*` or current
`aask_private_*`. Import eligibility does not grant
dispatch authority: the foreground-causal system-mailbox selector must match the
exact dedupe-key family again, then collect only the outbox intent returned by
that mailbox execution. Its persisted `sending` transition precedes provider
entry, replay observes the same intent, and an older generic notification or
unrelated pending delivery cannot hitchhike. Private completions retain their
Web-owned exact-text, member, expiry, and direct-route assertion at every
provider attempt; non-idempotent transport work remains checkpoint-gated. Fresh
conversation input continues to preempt this pass.

An authenticated current-sender private exact completion does not mutate the
member's ordinary conversation when the notification is queued. After the
live-authorized same-channel delivery reaches the durable outbox's canonical
`sent` state, the hosted runtime uses its intent as the recovery journal. Partial or ambiguous
provider receipts remain retryable or abandoned and never participate, even
when they retain message metadata. If queue-time resolution found an
existing ordinary direct session, the intent binds the exact ID returned by the
hosted-default continuity lookup before the notification target is projected
read-only. Supported model or reasoning changes do not erase that causal
binding; only fallback resolution without an ordinary session stays unbound
until the first attended direct turn. If that turn starts before delivery
finishes, it atomically binds the current intent to its exact session without
importing text, advancing the turn count, or clearing resume state; those
effects remain gated on canonical `sent`. An omitted binding identifies a
pre-rollout intent and fails closed; only an explicit current-writer null may
wait for that first session. No route-sibling heuristic may choose the owner.
A canonically sent field-present obligation is exempt from ordinary terminal outbox
pruning until its journal reaches `applied`, after which ordinary retention
resumes. The import appends the exact reviewed assistant text once,
advances the session once, and clears both stale native provider-resume aliases.
An interrupted import converges from that journal, and canonical direct
attended resolution repairs it before provider-resume selection. An ordinary
direct scheduled occurrence repairs only an obligation already bound to its
exact session before provider-resume selection; it cannot claim explicit-null
unbound work. The direct output-only Assistant Ask continuation applies the
same bound-only rule before provider planning because it can be the next
same-session history consumer. Hosted text turns use their nested
direct-conversation route plus accepted assistant-input authority; multimodal
payload shape is irrelevant. A direct exact notification that resolves the
ordinary session also applies bound-only repair before it can append newer
history; it cannot claim explicit-null work, and a genuinely detached session
cannot import an obligation bound to another session.
The runtime recognizes this
exception only from the complete queue-only, exact-text, one-mailbox-item,
direct Linq-or-Telegram private-completion proof plus its matching durable
delivery. Rejected completions, an expiry marker alone, and all generic
detached notification sessions remain isolated.

A legacy usage-referral notification can be authority-less even after Web has
repaired its producer, because the local system mailbox may already have
persisted the old wake and advanced the import watermark. The bounded Web scan
therefore re-signals only the existing pointer. Immediately before system-
mailbox execution, the runtime recognizes only the exact direct-Linq explicit
referral identity and asks the existing signed external-route authority owner
to reassert its frozen member, channel, directness, and target. An authorized
candidate gains proof only in the in-memory wake and then uses the ordinary
audience guard and provider-entry recheck. The exact non-retryable unauthorized code records a terminal no-send for the same pending item so the contiguous handled-through
sequence can advance; missing transport, timeout, and other retryable failures
leave that item ordered and pending. No payload mutation, replacement item,
cursor rewind, or fallback route exists.

The group runtime returns only the request id and schema-checked bounded answer
through the signed completion control path. Web reloads the request, rechecks
the exact membership generation, runtime fence, expiry, and original private
route, then appends one deterministic encrypted `assistant.ask.completed` item
to the bound private runtime. The first committed completion wins. The private
runtime treats it as correlated untrusted data and may run one output-only
follow-up after current route validation; it cannot recurse into Assistant Ask
or invoke side-effecting tools. Once Temporal accepts the completion's
pointer-only signal, Web starts the same payloadless direct ensure so an active
private runtime can import it immediately. A typed `cannot_answer` bypasses the
private provider continuation and queues one fixed, self-contained
earlier-question failure response exactly; it cannot be paraphrased into an
expiry or execution-failure claim. The completion mailbox outcome carries that
new intent id into the same foreground-causal collection pass.

If that joined-group completion and private input are both pending, the
completion uses the existing foreground-causal mailbox lane only when its
occurrence timestamp predates the oldest pending input. A fresh turn derives
that cutoff from the bounded accepted-input batch it already owns. A pass with
no fresh batch reads the existing complete pending-input index. Both paths use
the input's `occurredAt`, not its later receipt time. Missing, incomplete, or
invalid evidence fails closed without backfill or compaction on the foreground
reply path; existing background maintenance remains the only repair owner. The
completion then owns the next assistant pass, and the existing output-only
continuation composes and durably queues one natural Murph response under its
stable idempotency key before the still-pending input runs on the next pass. A
newer completion does not overtake older personal input. This ordering contract
ends at durable intent creation; ordinary carrier retry ordering remains scoped
to one assistant turn so a retrying Ask send cannot block all newer personal
replies. The mailbox
remains transport, not an Ask-specific delivery coordinator.

The signed group-tool Web route returns the deterministic opaque request id in
`x-murph-assistant-ask-request-id` on both accepted and sanitized failed Ask
responses. On failure, Web may also return the underlying Prisma code only when
it matches `P####`, in `x-murph-assistant-ask-diagnostic-code`. Cloudflare
validates both exact shapes before adding them to its typed control-plane error.
The private runtime may expose only the validated request id, diagnostic code,
and HTTP status to the model; raw exception messages, response bodies,
membership ids, and runtime ids remain hidden. These headers are correlation
metadata only and are never accepted as routing or authorization input.

The reverse `consented_member` adapter uses the same mailbox lifecycle but a
different admission and delivery policy. An authenticated group turn first
posts a server-authored permission request through
`murph.group_data(action="post_disclosure_request")`. Web stores its exact
canonical natural-language permission and digest. It derives a stable request
id and provider idempotency key from the exact group, trusted accepted-input id,
and permission digest. Replay succeeds only when the stored group,
provider-message lookup, text, and digest still match. Only an already-current
member's verified added Like reaction to that exact message creates a new
append-only grant generation for that membership; the reaction does not create
membership. Each verified provider reaction event derives one grant id, so
duplicate delivery cannot recreate a revoked grant. `read_current` exposes an active opaque `grantId` with that member
and exact permission. The model cannot supply or recover any hidden target id.
In a private runtime, the existing `list_memberships` response also exposes
that member's active grants as a top-level additive `disclosureGrants` array;
older Web responses without the field normalize to an empty array. Revocation
may select only an exact id from that private read.

Inventory-v2 membership responses additionally expose a `participantRoster`
result on each entry. Inventory-v3 retains that roster and adds per-membership
action availability. Available rosters report the real human chat count,
including the requester, and safe labels for the other people. Missing routes,
unsupported providers, incomplete rosters, and provider failures stay scoped
to one entry; optional Contacts failure falls back to masked hints. The query
capability is an expand/contract boundary: existing runners send
`membershipInventoryProtocol=v2`, while new runners send v3. New Web accepts
both versions and omits both expansions for callers without an exact supported
marker so old strict response parsers keep working. Deploy Web before recycling
Cloudflare/runner onto v3, and roll back the runner to v2 before Web.

For `murph.group_consult(action="ask_member")`, trusted runtime code injects one origin:
either the current accepted non-direct group input and signed route or one
claimed canonical scheduled-automation occurrence for that group runtime. Web
resolves the supplied current grant selector, binds the group runtime, personal
runtime, exact membership and grant generations, permission digest, injected
origin, and ten-minute expiry, then appends a `consented_member`
`assistant.ask.requested` item to the personal mailbox. Email, direct,
unverified, stale, foreign, or model-selected invocation data fails closed. The
group action targets one grant and one question; it never performs implicit
roster fan-out. The group runtime, exact grant, and trusted invocation derive
the request identity. Exact retries reuse that mailbox item, a changed question
for the same grant conflicts, and another current grant in the same invocation
is independent.

The one-time current-sender adapter exposes internal group actions with one
opaque `message_ref` and no member, question, or route argument. Trusted
group-turn state requires that ref to name an accepted input in the current
turn, so independent simultaneous requests can each be submitted. The resident
group model infers whether the answer belongs in the room or in the speaker's
direct thread from ordinary conversation. If that is genuinely ambiguous, it
registers the exact request and asks a concise natural clarification; the same
speaker's later natural answer resumes it by that answer's exact ref. Members
never need a command or exact reply form.

Web reloads each exact source and is the sole identity, route, and admission
owner. It derives the sender, locks every canonical and bounded legacy request
alias, prevents replay from changing the already-fixed result destination, and appends at
most one request. A private request must already have a current same-channel
direct route. A group-bound request must first deliver the deterministic room
notice; notice failure prevents the Web call. Missing private routing returns
immediate concise recovery guidance without enqueuing personal work. The
mailbox item persists one `current_sender_personal` read target, a separate
`origin_context` or same-channel `requester_direct` result destination, and the
self-only permission text before the personal runtime starts. The request id is
derived from the exact source, not the destination, so replay cannot change the
stored choice. The clarification pointer copies no question text, expires after
ten minutes through the bounded hourly retention owner, and is also removed by
account deletion. Current-sender clarification and continuation transitions use
the existing stateful dynamic-tool chain in provider request order, so an
earlier clarification settles before a later continuation may begin its notice
or Web effect; independent new exact-ref requests remain concurrent.

At accepted App Server request intake, strict parsing precedes one turn-local
decision claim per exact accepted ref in App Server request arrival order. The
claim happens before dynamic-tool lane selection or the pre-tool hook, so a
later immediate `new` request cannot overtake an earlier serialized
clarification or continuation. A different same-ref clarification, group,
private, new, or continuation decision fails before a notice, Web admission,
or clarification write. Exact repeated group decisions share one in-flight
notice; notice failure retains the group claim for the invocation rather than
allowing a private switch. Different exact refs remain independently concurrent.
The claim is invocation-local only. Web's canonical exact-source request
identity remains the durable replay and destination fence across invocations
and restarts.

Prepare reloads the same source and revalidates membership, group routing,
permission, fixed result destination, and any required private route immediately before
private context is read. The personal read-only child proposes one candidate
under that immutable permission. There is no incoming model reviewer. One fresh
one-shot outgoing reviewer has no personal workspace, history, application
tools, network, audience choice, or delivery route. It receives only the fixed
permission, question, and candidate and returns only `allow` or `deny`; it
cannot rewrite or redact. Invalid output, refusal, timeout, provider failure, or
ambiguity fails closed, and denied candidate bytes do not enter a Murph mailbox,
vault, assistant state, operational log, or error.

Completion cannot change result destination. `origin_context` uses the existing
authorized group completion. If a valid answered group completion was already
persisted when the current sender loses personal runtime access, provider-entry
authority returns the existing fixed-fallback signal and the outbox substitutes
the non-disclosing terminal before provider dispatch. Malformed envelopes and
destination mismatches remain authority failures. `requester_direct` uses the
existing same-channel private notification with exact reviewed text and a
separate deterministic delivery identity. It cannot occupy the canonical group
completion/fallback identity. If that direct route disappears after admission or at provider entry,
or if the request expires before prepare, Web persists a fresh non-disclosing
`cannot_answer` completion to the already-authorized originating group; the
private answer never falls back. Replay, restart, and concurrent prepare or
completion observe the persisted terminal result. Provider-entry replay checks
that fallback before live-route authorization, so route recovery cannot revive
the superseded private effect after a lost authority response. When the private
effect committed first but its detached-control response was lost, expired
control replay re-hands that effect and leaves any fallback conversion to its
provider-entry owner rather than creating a competing terminal. A detached
runner must requeue rather than consume a terminal or unavailable response that
has no persisted completion.

New callers identify the strict protocol with the single
`currentSenderProtocol: "v3"` body field. During Web-first rollout, Web rejects
deployed unmarked old `ask_current_sender` bodies because those runtimes cannot
prove that the required exact-room notice preceded the personal read. That
optional group consultation fails closed until the runtime is recycled. Web
continues to accept unmarked old `message_current_sender` bodies for private
delivery, whose authority has no room-notice prerequisite, and drains
already-accepted `group_sender` or `group_sender_private` mailbox work. It
reloads the exact source and preserves the old private call's meaning. New work
writes only the unified current-sender target and separate result destination.
The undeployed dual URL marker, model-authored destination dialect, and
intermediate request-id alias are rejected rather than preserved. Remove the
old action parsing and legacy request-id lookup eleven minutes after all old runners are
recycled: the existing ten-minute request TTL plus a one-minute queue margin.

For `consented_member` requests, on an allow the completion control path
revalidates the group, personal
runtime, membership generation, grant generation, permission digest, origin,
expiry, and active fences again. It appends one deterministic
`assistant.ask.completed` item to the bound group runtime. The trusted `origin`
discriminant owns what happens next. `accepted_input` immediately starts one
isolated output-only continuation in the bound caller group. The group Murph
receives the reviewed answer as bounded untrusted data plus its existing room
history, may resolve public references, and has no target private read or tool
authority. Its ordinary outbox intent retains the completion id, expiry,
deterministic delivery key, and route proof for provider-entry revalidation.
`automation_occurrence` does not wake the group runtime or create a delivery.
The live scheduled Codex turn
starts every selected ask, then uses ordinary shell waits and exact replay to
poll each accepted `ask_member` call until it returns completed or unavailable.
The existing request expiry bounds the loop. Web returns a flat completed
result only after the ordinary cron owner revalidates the current canonical
automation and non-direct Linq route immediately before the tool call, and Web
revalidates the same request, completion, member, grant, permission, target
runtime, origin, expiry, and runtime fences. An unavailable result ends that
request without an answer, and no callback is held open while the member
runtime works. Cannot-answer uses the fixed non-disclosing result. The original
private-to-group continuation retains its
legacy payload shape without an `origin` object. Leave/rejoin and revoke/regrant
produce new generations, so old work cannot cross either lifecycle boundary.
For accepted-input delivery, if live authority disappears after an exact answer
is queued, its existing outbox intent retains the completion id, deterministic
delivery key, and authority expiry through terminal disposition. The runner
rewrites that intent's text and media to the fixed text-only cannot-answer copy
before provider entry. At expiry it uses the outbox-owned deadline even if
mailbox retention has already
removed the request and completion rows; before expiry Web still owns live
revocation revalidation. The final egress claim permits only the structurally
bound fixed fallback without reviving the private grant. Scheduled-origin
completion has no outbox obligation and remains readable only by the one exact
same-turn replay while its live authority remains current.

Web caps retained permission history at 25 rows per group and retained grant
generations at 25 per group and 25 per member. Counts run under the canonical
group/member locks after deterministic request/reaction replay checks. Thus an
exact replay still succeeds at the cap while only a fresh append receives the
typed limit disposition. Only `read_current` decrypts and returns active
disclosure grants. Mutation summaries from `create_join_link`, `post_join_offer`,
and `update_display_name` do not open unrelated permission text or depend on
that secure-box operation.

`post_join_offer` is an explicit request to publish the native consent surface.
Web may satisfy it without another provider send only when a covering active
offer already exists. Grants held by current hosted members never suppress the
offer: a provider-room participant who has not joined the hosted group may be
the intended recipient. Its canonical reaction sentence discloses that offered
health values include source names and that sleep-stage values also include each
source's recorded time. The same source-aware meaning applies to existing health
scope keys and active grants; there is no separate source-details permission.
A fresh request returns `sent` only after the provider send succeeds and its
message binding is durably recorded. When the room explicitly asks to repost,
the semantic `offer_access` action carries the exact current accepted Message
ref. Assistant Engine verifies that ref in the current group turn and maps it to
an additive request identity; Web uses it in provider idempotency and bypasses
covering-offer reuse for that request only. Web reads the locked current policy
and join code without creating or replacing group configuration; omitted scopes
therefore retain the exact current permission set, while conflicting supplied
scopes fail closed. Exact replay remains one send. After the replacement
binding commits, Web revokes older active offers in the same transaction; send
or binding failure leaves them active.

An unfinished child leaves the request pending. Before invocation return,
checkpoint, shutdown, fence loss, or workspace replacement, the runtime
interrupts the exact child, waits a bounded grace period, terminates only that
proven-owned process if needed, proves exit, and only then releases the
workspace. Child failure cannot interrupt or poison the resident App Server.

Assistant Ask is hard-cut across Web and the hosted runtime. Web always admits
otherwise-authorized requests; there is no producer flag or disabled protocol
mode. The first compatible runner bundle remains the rollback floor while an
Ask request or completion can remain in a mailbox or restored workspace. Roll
below that floor only after the full ten-minute request lifetime has elapsed
and pending work has drained or expired; prefer a forward fix when imported
items may remain.

The consented reverse adapter is also hard-cut with no producer flag or disabled
protocol mode. The first compatible runner bundle remains the rollback floor
while a request or completion can remain in a Web mailbox or imported runtime
state. Roll below that floor only after the full ten-minute request lifetime has
elapsed and pending work has drained or expired; prefer a forward fix when an
imported item may remain.

### Deploy Compatibility Rule

Any web-to-Cloudflare or Cloudflare-to-web protocol change must land in this
order:

1. Consumer tolerant first: the new consumer must handle the old producer.
2. Producer dual path second: the new producer must still emit old-compatible
   work.
3. Contract later: remove the old path only after both services have been
   deployed and production lag is clear.

Do not add a deploy orchestrator or generic capability system by default. Use
this compatibility invariant first, and only introduce heavier machinery when a
specific protocol change cannot be made safe with the sequence above.
The mailbox provider fact uses the already-deployed reader's tolerance of
additional fields: deploy Web's `assistantProvider` response and semantic
usage-denial empty response first, then the strict Worker/runner reader. The
new reader rejects an old response before importing input; it has no fallback
configuration request. Keep Web at that protocol floor while a new reader is
deployed. Old readers accept the new response and retain their former provider
consistency check until they drain.
Shared accepted-message targeting is a runtime-only strict outbox-shape change,
so its reader and writer ship together in one runner bundle. Deploy Cloudflare
and that runner with `container_rollout=immediate`, and require managed-container
smoke to report the exact new runner-bundle fingerprint and prove its assistant
CLI surface contract before accepting targeted work. There is no Web ordering
dependency. A rollback to the prior bundle is safe only before the first
`nativeReplyRequested: true` intent is written. After that write, the new bundle
is the hard rollback floor because a workspace, checkpoint, or retained outbox
intent may contain the marker. Do not try to prove an incident-time drain;
forward-fix instead of adding a compatibility reader or dual writer.
The session-routing and outbox-dedupe SQLite projections follow the same
runtime-only hard-cut discipline. Deploy Cloudflare and the projection-capable
runner together with `container_rollout=immediate`, require managed-container
smoke to report the exact new runner-bundle fingerprint and assistant CLI
surface, and let all old runners drain before any assistant turn can publish
`session-routing.sqlite` or `outbox-dedupe.sqlite`. The first publication of
either projection makes that runner bundle the hard rollback floor for the
workspace. A pre-projection workspace may still migrate its complete valid
`indexes.json` forward, but a migrated hosted workspace must forward-fix rather
than reopen below the floor; local downgrades below the projection-capable
release are unsupported after migration. The existing runner health gate
replaces a below-floor warm shell before workspace invocation, so this contract
needs no aggregate dual-write, compatibility marker, or reconciliation owner.
Native iMessage response cards follow the same runtime-only hard-cut rule.
Deploy Cloudflare and the runner bundle together with
`container_rollout=immediate`, then require managed-container smoke to report
the exact new runner-bundle fingerprint and assistant CLI surface before card
traffic begins. Ordinary outbox records and hosted delivery side effects omit
the optional `card` field, so a new Worker with an old runner remains safe for
ordinary work; an old runner cannot produce cards. A new runner that has
written or emitted a card-bearing record or side effect must not be paired with
an old Worker. Before the first card-bearing value exists, the prior bundle is
a safe rollback. Afterward, the new bundle is the hard rollback floor for
workspaces, checkpoints, retained outbox intents, and side effects; forward-fix
instead of restoring an older reader. There is no Web deployment dependency.
Preference sparse deltas and cross-lane causal sequencing are hard-cut. Web
always produces the sequence-aware delta and supports the signed input-bound
personality transaction; there is no complete-snapshot producer or disabled
write mode. The hard-cut Web build rejects the retired direct-vault
causal-sequence action. The first sequence-aware Cloudflare consumer and that
Web build are rollback floors while preference items or personality watermarks
exist. Deploy behavior-changing consumer updates with immediate runner rollout
and prove fleet convergence; prefer a forward fix over restoring a legacy
producer or parser. Hourly mailbox retention may encounter a sequence-less
preference row that predates the hard cut and was deliberately exempted from
constraint validation because its lane sequence was already consumed.
Retention deletes that expired legacy tombstone only while it remains at or
below the authoritative consumed watermark. It never updates the row under the
new constraint or fabricates a causal sequence; current sequence-bearing rows
continue to retire in place.
For the `conversationInputAhead` checkpoint and owner-release callback rollout,
deploy Cloudflare Worker plus runner first with immediate container rollout,
wait for the managed-container smoke to prove the new bundle, then deploy web.
During the first phase the new runtime continues to understand an old web
deployment's `foreground_pending` response, and owner-release calls to an old
web deployment may fail without affecting completed work. After web deploys,
checkpoint responses may add `conversationInputAhead` and the callback can emit
the existing Temporal recheck signal. The new producer may also attach the
positive `immediateRecheckRequested` query for invocation-local schedule edges;
old producers omit it and retain owner-horizon latency. Web must therefore be
the last deploy when removing due-wake level triggering, and the first rollback.
An old runner ignores the additive checkpoint field;
durable mailbox lag and the existing owner horizon still recover the input,
although its old post-upload wake interruption may retain the extra-snapshot
latency. The versions are correctness-compatible in either direction, so either
side may be rolled back independently during this compatibility window; the
recommended order minimizes the time spent on the old latency path.
Because the Temporal worker can deploy automatically before the manual
Cloudflare worker rollout, new Temporal-to-Cloudflare `ensure-processing` fields
must either be accepted by the currently deployed worker or keep processing
pending with `retry_later` until the consumer deployment catches up.
The positive-only `assistantExecutionBlocked` field is therefore deployed to
Cloudflare before Temporal begins sending it. It is valid only with an explicit
`system_mailbox` mode and exists for one invocation: Web remains the policy
owner, Temporal derives the field from the current blocked reconciliation fact,
and the runtime skips assistant admission while still draining model-free
system work and retaining the canonical assistant wake. It is not durable
Cloudflare state and cannot attach to default foreground processing.
The optional workspace `systemMailboxFrontier` fact is a separate rollout seam.
An omitted field means an older Web producer. `model_free` means eligible live
model-free work exists beyond the runtime's handled-through frontier, including
behind a default-owned item; `default_owned` means live work remains for ordinary
default processing with no eligible model-free item. `null` means no system work is admitted by the
current reconciliation facts. For active access, Web derives that result from
bounded ordered mailbox lookups using the shared kind and exact-notification
policy. This scheduling fact does not advance the handled prefix. For inactive access, Web emits `null` without a
mailbox read so Temporal can retire its pointer projection while the durable
mailbox remains canonical and can be re-read after reactivation. Deploy the
tolerant Temporal consumer before Web begins emitting the classification.
When an existing mailbox kind moves from `default_owned` to `model_free`, or
admission expands past an unrelated default-owned item, deploy the Cloudflare
runtime consumer before the Web classifier. Old Web remains
compatible with the expanded runtime; new Web paired with an old runtime keeps
the item durable but cannot make progress until the runtime is upgraded. Reverse
that order for rollback.
Because explicit-null retirement removes Temporal's last local reason to wake,
every Web owner that restores active access must append a deterministic
`runtime.maintenance-requested` mailbox item in the same transaction as the
access change. The normal exact-pointer signal is only a latency hint: the
existing bounded mailbox-handoff sweep recovers a failed first signal from the
durable item. Direct `invoice.paid` recovery, won or reinstated disputes,
Family subscription recovery for its bounded active roster, and established
member Family invite acceptance all use this one handoff. Stripe receipts retain
the exact mailbox pointers for replay. Ordinary successful active-to-active
billing events append no restoration item and do not wake the member or roster.
Web-to-Temporal signal kinds have the same compatibility constraint: add
workflow `patched()`/version gating for any new signal that changes wait or
reconciliation behavior, deploy the Temporal worker before web emits that signal, and
keep old histories replaying the old invalid/no-op signal behavior.

The completed PR65+PR66 runtime reconciliation change was an explicit hard-cut
exception to the tolerant deploy sequence above. It deleted the old demand
Activity and legacy direct demand signals; operators stopped the old workers,
terminated the incompatible histories, deployed the matching web, Temporal,
and Cloudflare builds, and reseeded the current lineage. Do not repeat that
history reset for repository relocation. Existing Cloudflare Durable Object
state was not canonical product truth for that historical cutover; the runner
schema dropped the retired `runner_bundle_slots` table during schema migration
instead of requiring a manual Durable Object wipe.

Hosted producers for exact user-visible events append one `HostedMailboxItem` in
the same transaction as the product/control-plane mutation that made work
necessary. Large payloads use `HostedMailboxPayload`; lane sequence allocation
uses `HostedMailboxLaneCounter`.
`HostedMailboxLaneCounter` also carries the durable per-lane `consumed_seq`
checkpoint replay floor. The system lane advances that floor from its
checkpointed handled-through status. After restore, a zero-row system import
uses the existing workspace checkpoint path once when both local system
progress cursors are at least canonical and one is newer. Equal,
canonical-newer, crossed, missing, or malformed progress does not trigger the
repair, so the runtime cannot roll canonical progress backward or create a new
wake owner. At the conversation lane's successful
`idle_shutdown` checkpoint, the runtime instead carries up to 256 exact mailbox
item ids whose local inputs have terminal evidence. In the same transaction as
the accepted snapshot CAS, Web stamps `consumed_at` only on matching same-user
live `conversation.message` rows at or below the snapshot's imported watermark,
then advances `consumed_seq` only to the item immediately before the first
remaining live unstamped row. Thus a terminal item at sequence 20 cannot move
the floor across an unresolved item at sequence 19. A missing event, missing
input-to-mailbox mapping, missing row, malformed sequence, retryable reply
failure, checkpoint conflict, or transaction rollback fails closed without
acknowledging that item or crossing its gap. Status-only assistant or
canonical-runtime checkpoints never stamp conversation rows.

The local hosted pending-input index uses schema v2 for this exact-ack protocol.
Its fixed-size image-completion hint is a rebuildable foreground projection:
the v2 index remains canonical, positive authority publishes first, negative
authority publishes only after canonical state, and a missing hint rebuilds
once from the complete index.

Terminal conversation ids stay in the checkpointed snapshot until a later
mailbox fetch returns a `consumedSeqByLane` floor covering them; the wake probe
checks terminal evidence so those retained ids do not schedule another reply.
Every import result, including an empty or replay-only fetch, carries a newer
authoritative conversation-consumed floor into the existing checkpoint status.
Older or absent floors cannot regress it, and observing the floor adds no
separate checkpoint or mailbox request. At the quiescent idle boundary, compact
acknowledged terminal inputs before deriving the default-processing wake, then
reuse that exact handled-item selection in the snapshot. This prevents a
terminal-only index larger than the bounded wake probe from repeatedly arming
its maintenance timer. Inputs without terminal evidence or committed server
acknowledgment remain retained. The idle checkpoint still derives system
progress from the builder's latest accepted workspace generation.
When more exact ids are pending than the checkpoint request cap, v2 persists a
batch cursor in the same snapshot and rotates later checkpoints through the
remaining ids. It never deletes an id merely because it was selected, so a
blocked earlier sequence cannot make the first batch permanently starve later
terminal rows.
On first compaction of a deployed v1 index, the runtime preserves every input
id that v1 still records and recovers an omitted retained event only when its
terminal evidence already proves handling completed. V1 did not record whether
an omitted nonterminal event had once been admitted and later dropped or had
always been context-only while auto-reply was unavailable. Those ambiguous
events are therefore categorically nonreplyable; enabling a channel later must
not resurrect them as stale outbound work. This fail-closed migration can leave
a bounded legacy admitted input unreplied, but it cannot send an unsolicited
historical message. Exact terminal item stamps are idempotent, and repeated
idle checkpoints safely resend them until the durable floor confirms the
accepted transaction.

Mailbox retention clears payload ciphertext in place rather than deleting an
accepted conversation gap. At the inclusive 30-day deadline, an unconsumed
conversation row receives `policy_non_reply.content_expired`, `consumed_at`, and
content-retirement metadata in the same statement that deletes its payload
sidecar and clears inline payload fields. The lane counter advances only through
the first remaining unconsumed conversation sequence; it never jumps across a
younger gap. Policy non-reply tombstones remain as durable terminal evidence,
while ordinary content-free mailbox tombstones may be pruned after their
separate structural window.

Assistant transcript retention uses only the user entry's stamped
`contentReceivedAt`. Projection `createdAt`, accepted-turn journals, and input
events are not fallback receipt owners: normal settled-snapshot cleanup may
delete the journal and input before a later retention wake. The rollout is
therefore two-phase. Phase one stamps every new user entry and preserves every
unstamped legacy entry. After immediate runner rollout is verified, operators
record the fleet-convergence instant and apply the additive mailbox migration,
which re-arms every persisted snapshot once and advances its workspace CAS
version without changing checkpoint time. Any invocation holding the prior
version must retry instead of overwriting that wake. The existing hourly cron
signals five due snapshots per successful run; each wake scrubs receipt-backed
captures, parser output, projections, inputs, and stamped transcripts while leaving the
unstamped legacy pair intact. Operators must preflight aggregate queue capacity
and may not declare phase one complete until no due snapshot remains. After 14
complete days and phase-one drain completion, a separate phase-two migration
may re-arm persisted snapshots again and the runtime may retire every remaining
unstamped user entry. Until both gates pass, fail-closed legacy scrubbing is
forbidden because it can erase recent paired conversation history
irreversibly.

Accepted Linq reply and reaction delivery carry an earlier copy of the same
exact-item consume authority: the runtime keeps `answeredMailboxItemIds` on the
existing outbox intent, and the signed delivery callback stamps matching
same-user `conversation.message` rows with `HostedMailboxItem.consumedAt`.
For a reaction-only terminal turn, the provider-accepted reaction receipt is
persisted on that same intent before Web confirmation. A retryable or ambiguous
confirmation retains the receipt and exact ids and retries only the signed Web
callback; it must not replay the provider reaction or consume from an outcome
that lacks a concrete accepted receipt. A restart reconciles the retained
receipt through the same callback before the intent becomes sent. The ordinary
exact-item checkpoint acknowledgement remains an idempotent fallback, and its
terminal ids remain retained until a later mailbox fetch confirms the durable
conversation floor.
The mailbox fetch response returns both `consumedSeqByLane` and each item's
`consumedAt`. A usage-denied response still returns the server projection's
committed `consumedSeqByLane`; the request's imported cursor is never an
acknowledgement. Denial returns no items and clamps `maxSeqByLane` to the
requested import cursors without promoting the consumed floor. Replayed
conversation items at or below the checkpoint replay floor, or with `consumedAt != null`, are re-staged as conversation context with
a null reply target, never as fresh reply candidates. This keeps a workspace
restore or restart from re-replying to an already-handled message without a
side table or lane high-water advance past gaps. The runtime-progress monitor
uses that same terminal distinction without redefining the contiguous floor:
conversation candidates above the effective floor must still have
`consumed_at IS NULL`, while system-lane candidates retain their existing
live-row semantics. An imported `default_owned` system head, including
`member.action.requested`, is an intentional pause only while the
canonical read-only usage gate reports `ai_usage_limit_exceeded`. The monitor
classifies head ownership with the shared execution classifier's default
AI-allowed policy, including member preferences and clinical acquisition. It does
not opt into blocked execution: enrichment can pin the frontier after acquisition
finishes, and an old runner can leave these imported rows pending. Model-free
notifications and device heads remain alertable. Import must cover
the head and every live pending row already at least 15 minutes old,
with the highest aged sequence derived in the same bounded mailbox scan. Fresh
unimported suffix rows do not inherit the paused head's age; an unimported row
at the 15-minute boundary prevents exclusion even when newer rows also arrive.
Missing or impossible import evidence, invalid chronology, unavailable allowance, and
checks beyond the per-scan 25-member serial budget retain normal alerting. The
monitor records only an aggregate excluded-system-lane count and never changes
mailbox acknowledgements, allowance, or execution. When allowance returns, the
original handling age applies again. This remains a contiguous-frontier monitor,
not proof of completion for every later retained system item.
Access restoration is different: while a `runtime-control:access-restored:`
marker is still pending in the system lane, every row ahead of it was queued
while the member had no access. That head ages from the newest pending marker
and alerts after 60 minutes, not 15, because draining the backlog takes several
wakes. Once the marker is handled, later rows use the ordinary clock.
Every other unhandled system head ages from mailbox creation.
Imported `member.activated`, `device-sync.wake`, and `meal-photo.captured` heads
may await a foreground checkpoint within its existing publication deadline.
This requires current-owner terminal foreground evidence newer than the saved
workspace, valid chronology, and import coverage within durable high water.
Missing evidence or an expired deadline restores the original handling age;
import alone never grants this deferral.
Import, workspace version, progress generation, and workspace-wide wake changes
cannot establish completion or a deferral for that particular item. The runtime
still projects independent model-free and assistant deadlines through `nextWakeAt`
and `nextDefaultProcessingWakeAt`; those facts select future runtime opportunities.
Once the canonical handling frontier advances, the next live item uses its own
creation time. Durable transfer into a retained device operation can retire its
mailbox input before the operation finishes, so a clear mailbox does not establish
that every retained operation completed. Retained-operation health remains the
responsibility of its existing device owner. The selected
head and `COUNT(*) OVER()` come from that one lane-aware predicate. A stamped
conversation row is terminal, not usage-resume evidence; only staging, provider
start, or accepted delivery can establish post-denial execution for a remaining
candidate. The monitor probes at most one
row beyond its raw 20,000-candidate cap before runtime-access and usage-denial
exclusions and reports `scanTruncated` instead of scanning an exclusion-heavy
population without bound. A container rollout SIGTERM
additionally makes the runtime treat the idle window as elapsed and run its
normal `idle_shutdown` checkpoint inside the termination grace period.

`handledConversationMailboxItemIds` is an additive Cloudflare-to-Web checkpoint
extension. Deploy the Cloudflare worker and runner bundle first with immediate
container rollout, verify the managed runner fingerprint, and only then deploy
Web. The old Web parser tolerates and ignores the new field, while the new
runner retains terminal local ids until `consumedSeqByLane` confirms them, so
that producer-first window is replay-safe. If Web lands first, an old runner
sends no exact ids; Web stamps none and therefore cannot repair Telegram
progress until the runner converges, but it does not infer acknowledgement from
the old local index.

The v2 pending-index envelope is not readable by the preceding v1-only runner.
The first accepted workspace snapshot containing v2 is therefore a hard runner
rollback floor for that workspace; operationally, treat the new runner bundle
as the fleet rollback floor before admitting production traffic. After that
point, Web may roll back while the v2-capable runner remains deployed, but the
runner must be forward-fixed rather than restored below this floor. Returning
to a v1-only runner requires an explicit offline workspace migration that
preserves unresolved IDs and the exact batch cursor; incident-time Web-first
rollback is not sufficient. Already-advanced server floors remain valid because
they were derived from exact row stamps in an accepted snapshot transaction.
After rollout, verify that conversation lane floors converge toward
checkpointed imported prefixes and run a Telegram reply across a controlled
reload with no duplicate reply or multi-minute stall.

The existing Web instant Linq reply owner may answer the first two opening
messages of an eligible direct text-only conversation. Its second reply is only
the bundled identity question after the confirmed canonical welcome. Existing
chat-locked delivery rows cap the path at two and retain exact-event replay;
no step field or second outbox exists. Web claims before appending the second
inbound, and normal runtime egress consults that same ledger. Both confirmed
outgoing replies enter the ordinary encrypted conversation mailbox with their
inbound references, so import retains continuity and suppresses another answer.
Supplied identity, skips, immediate requests, missing history, and later turns
use the normal runtime. The existing shell/process warmup is unchanged; no
synthetic user message or speculative onboarding provider turn is introduced.
New Web with an older compatible runner uses the existing external-reply import
and egress contract; identity saves remain synchronous until the new prompt is
loaded. New runner with older Web preserves the runtime first-reply fast path.

Hosted Linq and Telegram conversation webhook routes read the raw body and
verification headers only in the route/service process. That code verifies the
provider payload, appends the canonical encrypted mailbox item transactionally,
drains any local non-mailbox side effects, and signals the per-user hosted
Temporal workflow with only `{ mailboxItemId, lane, laneSeq }`.
After signature verification, Linq `message.received` accepts the supported
top-level and nested provider shapes. An absent or null `parts` field normalizes
to the existing empty-message disposition, which records and acknowledges the
provider event without waking the assistant; a non-array value or unsupported
part type remains invalid. The ingress emits only bounded structural warning
fields for either compatibility acceptance or rejection, never part values or
the raw payload. A documented `imessage_app` part contributes only fallback
text or a fixed placeholder to the canonical message; its app identity, layout,
and URL are discarded before mailbox persistence. Unknown-sender admission and
blocked-content screening resolve one shared allow, blocked, or contentless
disposition from the same fallback text before direct or group first-contact
routing, regardless of admission mode. A card without fallback text remains
contentless at that gate; only accepted active-member canonicalization supplies
the fixed placeholder. Media-only first contacts retain their legacy behavior.
Cloudflare Email ingress verifies either a signed reply alias for an active
member or the fixed public sender route plus a trusted authenticated-sender
verdict, stores the encrypted raw message, appends the canonical encrypted
mailbox item through web, and attempts the same pointer-only Temporal signal
through a signed web callback. Signed reply aliases are private routing
capabilities; they do not prove SMTP sender identity. Web may derive the same
deterministic per-member alias as Cloudflare so settings can show the reachable
address, but settings should only present the alias after web has persisted the
matching reply-alias lookup key for route resolution.
Raw provider bodies, raw email messages, message content, verification headers,
provider secrets, and decrypted mailbox payloads must not be Temporal workflow
inputs, outputs, or history payloads. The pointer signal only wakes durable
orchestration; Temporal then re-reads web-owned reconciliation facts and, if
processing is needed, calls Cloudflare's short-lived `ensure-processing`
adapter. Linq webhook ingress and Assistant Ask request/completion append
handlers may additionally fire one best-effort direct
`ensure-processing` request (Vercel OIDC, no message payload). The post-response
helper waits for the real accepted-or-retry outcome, stays inside a 29-second
outer deadline, and may make exactly one retry only when the returned
`retryAt` plus a minimum command/response window still fits that deadline.
The relational latency phase records the final parsed direct result kind and,
only for `runtime_processing_accepted`, its bounded action and runtime attempt
id. Retry reasons and raw errors stay out of the trace; Cloudflare structured
logs carry retry reasons under the direct orchestration attempt id.
Linq reuses the appending transaction's admission and checks the committed
known-checkpoint owner; its direct hint overlaps the Temporal request as described
above. Assistant Ask first completes its normal server-bound append checks and
awaits Temporal acceptance before its direct ensure. A signal failure preserves
the existing provider retry path and never acknowledges the webhook as successful. Linq instant start follows the same rule: enrollment returns the
newly committed activation as an explicit per-request wake continuation instead
of signaling it first. Web sends no member-specific shell-prewarm request during
enrollment, message routing, or typing. The retired `runtime/shell-prewarm`
endpoint returns 404 without resolving a runtime owner, and its control client
and Durable Object RPC compatibility methods are removed. Older Web's
best-effort helper catches that optional failure; durable mailbox signaling and
the post-Temporal direct ensure retain their existing behavior. The memberless
inventory coordinator owns speculative preparation in every mode, and only
normal admitted execution binds a target to a member. Existing exact legacy
stop targets keep their recovery and deletion paths. This removal starts from
the supported unified fleet cutover and adds no persistent format or rollback
floor; deployment constraints remain in
[`apps/cloudflare/DEPLOY.md`](../../apps/cloudflare/DEPLOY.md#retired-member-shell-prewarm-transport).

The release-scoped ENAM standby is a separate optimization. A memberless
coordinator maintains at most one advertised
pristine slot after exact release, image fingerprints, architecture,
heavy-runtime, and content-free Codex App Server initialize/stop readiness all
pass. In allocation mode, one storage transaction removes that slot from ready
and records an opaque claim tombstone only for fence-free `default` work from
authenticated Web-direct ingress with a validated direct-attempt identity or
an authenticated request carrying `conversationWorkPending: true`. Temporal
derives that fact from fresh admitted conversation lag; generic default mode
alone does not qualify. Background-only processing and spoofed direct inputs
keep the unchanged exact-user target. A trusted foreground replacement may claim the
slot after the exact-user background fence is cleared rather than reusing a
child that is still shutting down. The requesting `UserRunner`
durably reserves the opaque stop target before immutable bind-once member
attachment, then opens its normal write fence and restores the encrypted
workspace. The real resident Codex App Server remains post-restore because its
launch identity is member-specific. Coordinator claim and bind share one 1,000 ms
deadline, capped by the remaining foreground command budget; no-ready,
stale-release, or coordinator failure before slot ownership
uses the unchanged exact-user cold target. A pending standby target is
reconciled before fresh-claim eligibility. For a member-bound target, one
bounded RPC to that standby-container owner validates the immutable slot, its
release, and the exact member, then reads native-container liveness. Only an
explicit warm status is `retained`; the durable `bound` row by itself is not.
Warm retention renews the handoff idle window and may repeat for the same
member without another coordinator claim. An explicit native stop or an exact
prior-release binding enters the existing one-way `retiring` to `retired` scrub
path. `UserRunner` clears only its exact stop target and only after that
retirement settles, after which the same eligible authenticated conversation
request may perform one normal fresh claim. Unknown native status,
failed retirement, foreign-member state, contradictory release authority, or
any result-identity mismatch retains the pending target and yields without a
second container. An ambiguous bind after the opaque target is reserved follows
the same retry rule, including when the retry arrives through Temporal.
Replenishment, readiness re-proving, orphan retirement, and stale-release drain
remain outside the accepted-message path. A claimed slot is never rebound or
returned to ready. Group chats do not own standby lifecycle; the member's
`UserRunner` remains the allocation and stop-target owner. Fenced preparation
reuses the exact immutable binding receipt from allocation or retained resolution
within that request, or reads it when no receipt exists. Invocation and wake
authorize the live bound member inside the slot owner. Withdrawal and account
deletion send that owner the exact slot/member target; the owner validates it and
acknowledges only after native destruction and durable retirement. Callers need no
binding readback after this acknowledgement. A member mismatch fails closed. A successful
fresh-start acceptance records the closed standby allocation outcome, bounded
reason, and elapsed milliseconds in the existing orchestration latency phase
breakdown and structured log. The selection log records the same metadata
before fence or readiness work so a later caller-budget exit remains
diagnosable without adding member or container identifiers. Failed, retried, or
superseded starts do not emit an accepted attribution.

Normal idle or completed-invocation cleanup retires the immutable member slot
only after native destruction succeeds and the interaction generation remains
unchanged. It then sends a best-effort retirement notification to the existing
user owner without awaiting that owner from the slot lifecycle lock. The user
owner reads the exact slot's durable retired binding outside its admission lock,
then conditionally clears only the matching pending target under that lock. An
active write fence or replacement target prevents the clear. No retirement hint
alone grants authority, and the notification adds no remote wait under the
foreground admission lock. A missed notification retains ordinary next-admission
reconciliation; the already-retired slot can answer without another native
liveness or destroy request. Warm reuse and uncertain stops retain their existing
ownership and recovery behavior. This uses existing slot states and bindings and
requires no Web, Temporal, or container-image wire change.

A Web direct ensure itemises the Worker's own cold path in the orchestration
phase. The Worker's step wrapper sums each step's elapsed time within that one
ensure, including rejected attempts: `runtimeOwnerClaimElapsedMs` (owner
`claim`), `runnerTargetReconcileElapsedMs` (`resolveRetainedStandbySlot`),
`runnerTargetRetireElapsedMs` (owner `retire`/`release` plus any slot stop and
readback), `standbyClaimElapsedMs` (coordinator claim), `runnerTargetSelectElapsedMs`
(owner `select_target`), `runnerTargetBindElapsedMs` (`bindStandbySlot`),
`containerReadinessElapsedMs` and `invocationStartElapsedMs` (which includes the
slot's own `prepare_launch`). A step that did not run is absent.
`runnerTargetPathKind` names the first target decision: `retained_warm`,
`retained_retired` (its successor shows in the select and bind timings),
`standby` or `fallback`. The direct handler returns these on the existing
orchestration latency response header; Web's control client sanitizes them
against its own contract and records them with the direct ensure's timing.
Neither side waits on them, and no request or log line is added. Old Web ignores
the header and an old Worker sends none, so Web and Cloudflare may deploy in
either order. Temporal-only cold starts are not itemised. Retry reasons stay in
the `runner.processing_finished` runtime log, not the trace.

Worker logs also report coordinator handler duration and remaining deadline,
and caller RPC settlement duration, outcome and late completion. The existing
opaque event identifier joins those records without message content or member
credentials. Retry paths emit phase timings even when no runner is selected.

The active-member replan durably
appends the original conversation item. For an exact model-approved instant
start, Web may already have a bounded tool-free Murph result generated beside
admission and enrollment after the exact chat/event acquired its delivery-ledger
claim. Once planning converges, only an exact model-approved active direct wake
keeps that claim for Web delivery. Every completed non-instant plan marks the
same row skipped before its fallback side effect. A caught planning failure
also skips an attempted claim before rethrowing; provider-started or encrypted
  ambiguous states remain final to that skip operation. Settlement reads only
  the exact existing event row under the chat lock and does not depend on the
  request-local generation promise, so exact replay can finish a rolled-back
  settlement without creating a skipped row when no claim exists. An unavailable
  result leaves the original conversation checkpoint unchanged. The eligibility request
  keeps source-part cardinality, so only one actual text part can use this path,
  and records whether the normalized source exceeded the classifier's bound so
  a partial representation cannot become a user-facing reply. A definite
  pre-provider route-read or projection failure confirms the attempted row was
  skipped before fallback; an unconfirmed skip stays retryable and suppresses
  the activation wake. A
skipped row or failed row with no encrypted payload remains terminal on exact
webhook replay; a failed row with retained payload may recover only that exact
body. An accepted result instead
passes through the existing
Linq delivery ledger, then Web atomically appends its ordinary self-authored
conversation row, stamps the original inbound and that outbound row consumed,
clears the encrypted pending body, and substitutes the outbound checkpoint for
the handoff. Web awaits that conversation-mailbox Temporal signal; only then
may the ordinary Linq direct ensure start and own readiness plus all runtime
authority. The runtime imports both consumed rows as context with null reply
targets, so the first exchange is available to later normal turns without
  answering the original inbound again. A different message or group transition
  waits while this exact delivery obligation remains unresolved. Runtime Linq
  provider entry carries the already validated mailbox event identity to the
  existing chat-locked Web egress transaction and resolves that exact instant
  row before claiming its own provider effect. Attempted, provider-started, or
  encrypted failed rows defer; any provider-correlated row ends the stale
  runtime send as already answered; absent and definitive uncorrelated
  failed-without-payload rows allow the ordinary runtime path. Provider
  acceptance remains irreversible sender ownership even when it observes a
  buffered failed receipt, and later receipts cannot transfer the inbound to a
  second sender. Already-answered terminally supersedes
  the stale runtime outbox intent without a retry, failure input, or recovery
  wake while retaining the exact reason for diagnostics. An ambiguous provider
  outcome starts no runtime wake and retains the exact encrypted reply for
  same-event recovery.

The latency contract no longer lists the retired shell-prewarm diagnostics; a
stored row that still carried them would be read with those leaves dropped.
The signal
reconciles both the foreground conversation lane and the already-durable
activation item. Web then
runs the deferred activation continuation so the existing best-effort activation signal
and pending group-join confirmation reconciliation remain intact. If replan,
delivery, or the conversation wake fails after activation commits, Web runs the
same continuation immediately. A process death between the activation commit
and receiving that continuation cannot erase the activation mailbox item.
Recovery from that window is provider-owned: Linq starts retrying only after its
10-second webhook timeout, does not specify the first retry delay, and may take
minutes to redeliver. That exact-event retry observes active access, and its
ordinary active-member conversation signal imports the pending activation item.
If the provider exhausts its retry campaign, only later member traffic provides
another wake, with no finite application-owned recovery bound. Enrollment
failure returns no continuation. The direct ensure is a latency hint, not a
second durable wake authority:
accepted Linq reply or reaction delivery stamps `consumedAt` on the exact
`HostedMailboxItem`, while Assistant Ask uses deterministic request/completion
ids, mailbox dedupe, and idempotent continuation delivery. Do not add
workflow-side direct-wake flags, derived-floor SQL, or lag netting merely to
avoid harmless post-delivery no-op ensures. There is no direct
Web-to-Cloudflare message path and no second durable wake authority. Temporal
remains the sole durable retry and reconciliation owner. The existing
Temporal scheduled-reconcile command also runs one bounded preference-handoff
sweep. Web selects supported system-lane handoff rows above the workspace's
authoritative imported frontier for active person runtimes or synthetic room
runtimes with an active owner or current participant, then rechecks canonical
runtime access and reissues their pointer-only `signalWithStart`. The supported
rows include preferences, due device-sync work, daily metrics, browser-vault
refresh, maintenance, and queued Clinical Records retrieval. Import transfers
retry ownership to the runtime, so the sweep never uses the later
handled-through frontier as signal authority. The mailbox row remains the only
work record and repeated sweeps are idempotent. This is a narrow backstop for a
missed first post-commit handoff, not a second queue or a generic mailbox-lag
scheduler. Other missed post-commit signals still have no Web cron backstop.

Hosted reply-latency telemetry records only boundaries observed by their owning
process. Its ingress `acceptedAt` value copies the mailbox row's PostgreSQL
`created_at`; because that default uses transaction-start time, the interval
from `acceptedAt` includes the remainder of the append transaction and must not
be labeled row-insert or commit latency. On a cold workspace restore,
`restore.objectFetchMs` remains the retry-inclusive wall clock for the whole
replay-safe object step. The final successful GET attempt also records
`objectFetchResponseHeadersMs` from request start until Fetch resolves the
response headers, and `objectFetchBodyReadMs` from validated headers until
stream EOF. Body consumption overlaps streamed hash/decrypt work and its
backpressure, so it is not pure network-transfer latency. These two bounded
numbers are appended to the existing in-memory staged phase breakdown; they do
not add a request, awaited reporting step, per-chunk timer, or separate log.
The same existing `provider_started` phase breakdown may subdivide
`automationLaneToAssistantServiceMs` into ten adjacent monotonic durations:
readiness, input selection, pass setup, candidate scan, group/operation scope,
terminal evidence, session preflight, cross-session context, prompt preparation,
and service handoff. When present, those ten values sum exactly to their parent;
outbox timing remains nested within cross-session context. Route-scoped
cross-session consumption reads one exact route record and at most one exact
pending receipt; it never inventories receipts on this foreground path. Indexed
outbox history retains the existing 100-record selection bound and reads canonical
files in batches of at most four, sharing the outbox inventory reader's bound.
Record validation, corrupt-file quarantine, stale projection cleanup, and final
chronological ordering remain with the existing outbox owner. Unanchored replies
validate their causal bound and exact route, then read the route watermark before
loading history. Incomplete/corrupt migration or blocked route state omits optional
prior-delivery context without loading those records. Explicit native replies
retain exact-target resolution independently of the unanchored watermark; the
existing pre-egress claim still revalidates consumption. The subdivision adds no
reporting I/O or awaited reporting work. The emitter omits a
partial or non-additive subdivision, and Web's best-effort parser drops the
malformed phase breakdown without losing the core provider-start milestone.
The complete subdivision is emitted only when the provider-producing group is
the first group processed in that automation pass. If an earlier group finishes
without reaching the provider, later provider starts retain the canonical path
but omit the subdivision so earlier group work and pass-shared history scans are
not misattributed; the scan-nesting statement applies only to an emitted complete
subdivision.
Because Web strictly parses phase-breakdown leaves and assistant milestone
values, deploy Web/Vercel first so its reader accepts any new runner-emitted
leaf or milestone before a runner emits it, and roll back Cloudflare
Worker/runner first, then Web/Vercel. Stored rows that carry a leaf the current
contract no longer lists (for example the retired UserRunner, shell-prewarm,
standby-allocation and container-start leaves) are read and merged with that
leaf dropped, never rejected.
The web-owned `provider_started` field
means the runtime observed a local Codex `turn/start`; it is not evidence of an
upstream OpenAI request or first token. The runtime may also emit metadata-only
`assistant_milestone` events for Linq typing request start, Linq/Telegram typing
acceptance and the first locally observed Codex output/text.
Direct typing begins when the model request fires: the existing provider-start
hook runs at the local Codex `turn/start` write, after thread setup. Direct Linq
attachment preparation may start earlier and hand off the same session then. Groups start typing only for
a held message draft, never for a no-reply or reaction-only draft. The engine
owns that exception and stops the session if reconsideration drops the message.
Web writes the schema-versioned boolean `orchestration.ingressConversationIsGroup`
with the deferred webhook receipt, from the directness used in the wake.
The typing monitor excludes stamped groups without runtime suppression callbacks
or milestones. Missing stamps keep existing behavior. The engine's turn
handle reports typing acceptance for the initial accepted-input journal and each
subsequent admitted input, including pre-provider probes and live steering.
Admission observes the same provider readiness promise regardless of import
ordering. The original acceptance timestamp is retained; inactive, stopped or
aborted handles contribute no new evidence. Mailbox staging never infers typing
from a process-global target map, and telemetry never delays admission. An accepted ephemeral Linq progress
send emits `progress_update_accepted` at the provider-acceptance boundary; a
failed or merely attempted send emits no progress milestone. Progress snapshots
the active provider request's accepted input ids when Linq accepts the send; it
does not infer turn membership from the workspace phase's initial mailbox
batch. The reply-latency monitor groups completed traces by their shared Linq
delivery and unresolved traces by their exact provider request, then measures
the earliest accepted visible response across progress and final delivery. A
progress update before the fixed 30-second boundary therefore suppresses the
latency incident, while a late update does not hide the breached wait.

Two additional metadata-only assistant milestones close the bounded observation
gap between staging and provider execution. `pending_reply_admitted` means the
runtime's existing pending-reply enqueue completed for a reply-eligible staged
input that was not already durably consumed.
`assistant_input_accepted_for_execution` means the runtime's shared
`beforeProviderAcceptedInputs` boundary accepted stored assistant input for
provider execution. That boundary is common to initial execution,
background/replacement recovery, and live steering. It reuses the accepted-event
read already required to resolve the current input and groups opaque input IDs
by traceable supported source; it performs no second vault read. Unsupported
sources are omitted without suppressing supported-source IDs from the same
accepted set.

Web stores the earliest observed epoch-millisecond timestamps as
`phaseBreakdown.assistant.pendingReplyAdmittedAtEpochMs` and
`phaseBreakdown.assistant.assistantInputAcceptedForExecutionAtEpochMs`.
Duplicate or out-of-order emissions remain idempotent. For these two unresolved
lifecycle milestones only, the exact owner may merge the same or a newer
authenticated runtime lease generation; a strictly newer generation may
transfer an unresolved trace to its accepting runtime attempt. The same
generation from another attempt and every older generation are no-ops. Provider
start, reply-attempt, accepted-delivery, and terminal evidence prevent that
cross-attempt transfer, and later ordinary milestones remain fenced to the
trace's current exact attempt. Both emissions use the existing queued
best-effort milestone path: trace read or write failure cannot delay or alter
admission, input selection, provider execution, retry, checkpointing, delivery,
mailbox consumption, or device sync.

These milestones carry only opaque assistant input IDs, the timestamp, the
existing source enum, the runtime attempt ID, and the bounded milestone enum.
They contain no message, prompt, transcript, route, phone number, email
address, identity, health value, provider payload, credential, or scenario label. They inherit the
existing seven-day trace retention and add no retention or state owner.

The bounded latency batch envelope accepts assistant and runtime milestones.
Checkpoint deadline publication sends its already-available email, Linq, and
Telegram runtime milestones in one request with the original timestamps. The
Web route validates every attempt fence before writing and persists each event
serially through its existing owner. Singleton requests remain supported; a
platform without a batch port uses them. Ship the additive Web parser before
the new runtime producer and retain it until those producers retire. An older
Web parser rejects runtime milestone batches, so that reverse skew can lose
best-effort diagnostic events; it does not affect checkpoint authority. No
buffer, timer, log suppression, or new telemetry owner is introduced.

For a later bounded production occurrence, verification must select only staged
trace rows inside an explicit accepted-time window and fixed row limit where
provider start, reply attempt, accepted delivery, terminal non-reply, and durable
mailbox consumption are all absent. Project only the opaque trace ID, opaque
assistant input ID, the two timestamp leaves and their presence flags, and one
derived lifecycle state: `staged_without_pending_admission`,
`admitted_not_accepted_for_execution`, or
`accepted_for_execution_without_downstream_outcome`. Order by accepted time and
opaque trace ID, or aggregate only by that typed lifecycle state. Do not project
member, mailbox, route, provider, delivery-target, content, or arbitrary JSON
fields. For the existing Linq trace owner, the bounded query shape is:

```sql
WITH bounded AS MATERIALIZED (
  SELECT
    trace.accepted_at AS sort_accepted_at,
    trace.id AS trace_id,
    trace.assistant_input_id,
    trace.phase_breakdown_json #>>
      '{assistant,pendingReplyAdmittedAtEpochMs}'
      AS pending_reply_admitted_at_epoch_ms,
    trace.phase_breakdown_json #>>
      '{assistant,assistantInputAcceptedForExecutionAtEpochMs}'
      AS assistant_input_accepted_for_execution_at_epoch_ms
  FROM hosted_ingress_latency_trace AS trace
  JOIN hosted_mailbox_item AS mailbox_item
    ON mailbox_item.user_id = trace.user_id
   AND mailbox_item.id = trace.mailbox_item_id
  WHERE trace.source = 'linq'
    AND trace.accepted_at >= $1::timestamp
    AND trace.accepted_at < $2::timestamp
    AND trace.assistant_input_staged_at IS NOT NULL
    AND trace.assistant_input_id IS NOT NULL
    AND trace.provider_start_at IS NULL
    AND trace.reply_runtime_attempt_id IS NULL
    AND trace.linq_delivery_id IS NULL
    AND mailbox_item.consumed_at IS NULL
    AND trace.phase_breakdown_json #>>
      '{assistant,terminalNonReplyCommittedAtEpochMs}' IS NULL
  ORDER BY trace.accepted_at, trace.id
  LIMIT $3
)
SELECT
  trace_id,
  assistant_input_id,
  pending_reply_admitted_at_epoch_ms IS NOT NULL
    AS pending_reply_admitted,
  pending_reply_admitted_at_epoch_ms,
  assistant_input_accepted_for_execution_at_epoch_ms IS NOT NULL
    AS assistant_input_accepted_for_execution,
  assistant_input_accepted_for_execution_at_epoch_ms,
  CASE
    WHEN assistant_input_accepted_for_execution_at_epoch_ms IS NOT NULL
      THEN 'accepted_for_execution_without_downstream_outcome'
    WHEN pending_reply_admitted_at_epoch_ms IS NOT NULL
      THEN 'admitted_not_accepted_for_execution'
    ELSE 'staged_without_pending_admission'
  END AS lifecycle_state
FROM bounded
ORDER BY sort_accepted_at, trace_id;
```

`$1` and `$2` are the approved bounded window and `$3` is the fixed row cap; do
not broaden either during incident verification.

Scheduled automation turns, including Flex-tier turns, have no user-ingress
reply trace and stay outside this monitor. It projects
`terminal_non_reply_committed` only from the assistant engine's existing durable
`suppressed` terminal evidence for the named input set, either immediately after
that write succeeds or when a replay reads the completed evidence. That marker
is an observability projection of the existing terminal owner; it is not a
second disposition record and does not advance mailbox consumption. Web keeps
downstream timing milestones scoped to the trace's exact current runtime
attempt. The unresolved admission and execution-acceptance lifecycle milestones
are the narrow pre-downstream exception described above. The terminal marker may
converge across a later attempt because authenticated user, source, and assistant
input ID identify the durable disposition being projected.
Terminal convergence and deadline refreshes carry the authenticated runtime
lease generation in the existing phase document. A strictly newer generation
transfers the unresolved trace's runtime-attempt ownership, the same generation
merges monotonically for that owner, and an older generation is a no-op. This
makes a recovery terminal and its deadline converge in either callback order
while preventing a delayed callback from the prior attempt from reclaiming the
trace. The trace's current attempt may publish its own deadline before terminal
telemetry arrives; cross-attempt deadline adoption still requires terminal
evidence, so an unrelated newer attempt cannot claim a merely staged trace.
The terminal projection carries the runtime's current checkpoint-publication
expectation. Whenever later dirty work restarts the idle window, the runtime
publishes a monotonic `checkpoint_publication_expected_by` milestone across the
same fenced attempt so every earlier terminal trace observes the reset.
All milestones merge into the existing phase document under a row lock. Emission
is queued off the reply path and may retry only the bounded staging/trace-row
race; it carries no message, prompt, response, reasoning, or provider payload.
Post-generation delivery guards must never create or overwrite the local Codex
start milestone.

The existing App Server `turn-completed` diagnostic additionally carries
cumulative, assign-once local offsets from that `turn/start` write to the local
RPC acknowledgement, the `turn/started` notification that proves Codex core
began the turn task, the completion notification, and completion-trace emission
after local drains. The RPC acknowledgement and `turn/started` notification are
independent deliveries and have no guaranteed arrival order. Its provider
request ordinal joins those offsets to the existing provider-result and
reply-dispatched timing entries for the same wake; the existing assistant
milestones remain the source of truth for first local output/text. The total
completion offset ends after local dynamic-tool/progress drains; the outer
provider-result boundary remains the separate assistant turn-timing entry. None
of these fields is an upstream request-start, response-header, or first-token
boundary. The offsets retain the existing same-process `Date.now()` clock
semantics, clamp negative values to zero, and must not be used for strict
ordering assertions if the wall clock moves during a turn. The existing
Cloudflare provider-egress GET/101 durations end at the Responses WebSocket
upgrade handshake; per-turn metadata and generation events live inside frames
that the interceptor deliberately does not inspect, so those egress logs must
not be interpreted as model latency or a durable attempt/turn join.

Runner-to-Worker legacy artifact reads carry one fixed-vocabulary purpose and
one UUID correlation id per logical fetch; retries retain that same id. Both
sides log only validated purpose/correlation metadata, timing, status, and
ordinal fields, never artifact refs or bytes. The allowed purposes distinguish
historical workspace restore/materialization, current canonical-write receipts,
and workspace artifact materialization. Historical purpose values stay readable
for older producers and diagnostics; the live runtime no longer reads pre-v2
workspace snapshots.

Repeated dirty hints while the same connection is already dirty do not append or signal
another device-sync wake; dirty coalescing remains the work-queue invariant,
and any stronger signal-delivery repair must be mailbox-wide. Redacted runtime logs
are diagnostic evidence only: they neither signal recovery nor contribute to
checkpointed import status, workflow completion, or status projection. They
remain subject to ordinary retention.
Historical `runner.accepted_attempt_failed` rows remain parseable. Their
`attemptLivenessProbeOutcome` recorded a liveness probe result
(`active`/`inactive`/`mismatch`/`unsupported`/`error`/`timeout`); `unsupported`
meant the expected probe method was unavailable, not that the child stopped.
The callback reports the number of rows actually persisted. If account deletion
removes or suspends the member before a draining runtime's diagnostic batch
arrives, the dedicated writer returns a successful zero-row diagnostic result
after rechecking primary member authority under the subject lock; database
failures remain visible.

Scheduled-job completion diagnostics expose `retryScheduled` after the cron
owner finalizes durable runtime state. Web prefixes that field as
`failureRetryScheduled` in persisted redacted log details. Generic automation
loss monitoring ignores failures that still have a scheduled retry and explicit
provider usage limits. The former Patterns-only usage-gate observation writer is removed; usage
admission and the shared reconciliation diagnostics keep their existing owners.

The signal consumer is a patch-introducing Temporal release because an exact
match can cancel an accepted timer and schedule the next reconciliation
Activity. Promote that private Build ID directly to Current with no Ramping
Version or prior reader eligible before Web can emit the signal. Once emission
is possible, do not route an older private worker until Web and Cloudflare are
disabled and every signal-bearing Workflow history has drained.

Linq typing-start events are verified, parsed strictly, and receive the ordinary
ignored acknowledgement. They schedule no member lookup, admission read, or
shell-prewarm request. Typing must not plan onboarding, bind routes, append
mailbox rows, signal Temporal, start runtime processing, send read receipts, or
add reconciliation work; it is never durable wake authority.

Mailbox processing must not wait behind Cloudflare container lifecycle
locks.

Non-conversation control wakes follow the same durable-work rule where they
own durable product/control facts. Manual runs and browser-vault refreshes
append system-mailbox control rows before Temporal is signaled. Device-sync
uses the same mailbox handoff shape: due-reconcile work is selected from
`DeviceConnection.nextReconcileAt` by the signed scheduled-wake sweep, and
dirty webhook freshness is persisted dirty state plus one clean-to-dirty
`device-sync.wake` handoff. Dirty rows are durable runtime work input, not
periodic scheduler input. Historical `runtime.mailbox-lag-observed` and
`runtime.device-sync-recovery-requested` control rows remain importable for
deploy-skew and drain compatibility, but there is no active producer for them.

`member.preferences.updated` carries a sparse canonical mutation delta, not a
replaceable snapshot. The local system mailbox keeps each imported preference
item and executes them in mailbox order. If an older item is waiting for its
retry time, later preference items remain blocked behind it; the runtime never
selects a newer preference item around that retry and never drops older pending
preference items during enqueue or checkpoint preparation. This ordering is
what preserves two adjacent changes to different personality dials without a
merge queue or second state owner.

Conversation batching across system events does not reattribute preference
intent: `assistant_style` and `personalization` updates select the requesting
accepted `message_ref`. Both prompt builders expose validated input IDs across
transports, independently of native reply/reaction eligibility. The runtime
checks membership in the current accepted scope, including inputs admitted live, and passes that input through the
existing signed authority callback. An ambiguous batch without a selected ref
fails closed. Web still reloads the selected message's canonical timestamp and
causal sequence before comparing each preference against newer Settings state.

Mailbox append also allocates one immutable per-member causal sequence under a
user-scoped transaction lock, shared by the conversation and system lanes.
That acceptance sequence, not lane import order or wall-clock time, orders
Settings deltas against conversational preference commands. System pending
items and durable conversation input records carry it to the canonical
preference owner, which stores only a per-field applied watermark. Web keeps
matching nullable per-field projection watermarks for tone, voice, Humor, Push,
Detail, and the conversational-only Unhinged dial. The four-case equality-aware rule applies at the canonical owner
and to Web's Humor, Push, Detail, and Unhinged projection: a newer sequence applies even
when the visible value is unchanged, an older sequence is a field-local stale
no-op while a fresh sibling still applies, the same sequence and value is an
idempotent retry, and the same sequence with a different value is a later
command in the same accepted turn. Web tone and voice retain their existing
watermark ordering. Tokenless v1 pending items map to sequence zero and drain;
they cannot overwrite a field whose zero-or-newer watermark is already
established.
Those watermarks live in the bounded canonical companion document
`bank/assistant-preference-mutations.json`, separate from the strict preference
value document. The canonical selector admits a bounded, cursor-ordered compound
batch. Foreground begins with the oldest fresh input in the current wake and
considers only later fresh siblings; background begins with the oldest replyable
pending input. The batch continues only across exact-successor positive
per-member causal sequences and either one direct-conversation actor/provider-
native reply anchor or one authenticated non-direct room with stable account,
delivery route, audience, projection readiness, and reaction boundary. A gap,
missing or legacy sequence, boundary change, or the 50-input bound ends the
batch and leaves the remainder pending. During that
turn, the accepted-input boundary passes the terminal provider input id to the
private hosted style operation. The signed Web transaction binds that id to the
member's live conversation row and derives the compound turn frontier; the
model supplies neither the id nor a numeric sequence. Exact-successor proof
prevents that frontier from crossing an intervening Settings row.

Hosted style set/reset atomically updates the Web projection and requested
per-dial watermarks in that transaction and, when at least one requested dial
applies, appends a sparse
`member.preferences.updated` event with `causalOrigin: "turn"` and the derived
frontier as `preferenceCausalSeq`. The new mailbox row's own transport sequence
does not become a second intent time. Runtime handling remains the only durable
vault mutation path. Until that event is imported, the invocation keeps only
Web's accepted effective dials as a turn-scoped overlay; `show` reads canonical
vault state first and overlays those accepted current-turn results. The overlay
is cleared when the invocation completes.

`runtime.pending-effects-reconcile-requested` is the pointer-only continuation
for a trusted owner-state change that may unblock an already-persisted runtime
effect. The owner mutation and control row commit in one transaction; the row
carries only the stable approval action identity needed to select the matching
parked effect. Attachment, destination, approval outcome, and authorization stay
with their existing owners. The runtime records the control receipt and performs
bounded delivery-effect reconciliation without continuing the assistant
automation lane. Reconciliation uses an observation-only approval read that
cannot create or refresh an approval cycle; only an explicit new action request
may refresh a denied or expired cycle. The row is never authorization or outcome
truth. When an already-active invocation imports the control row, it runs that
import's owned post-checkpoint effect immediately instead of waiting for a later
conversation message. System-only reconciliation does not become conversation
work, flip the foreground-yield signal, steer a provider turn, or start a
companion model reply.
Secure-action approval and denial use this shape because the exact attachment,
destination, and delivery identity remain in the runtime-owned parked intent.
When a pending vault-file action must surface an approval capability, the
assistant runtime keeps the approval owner's URL out of model context and
appends that exact hidden value only to the ephemeral delivery response. The
durable assistant transcript stores the capability-free semantic response, not
the transport-complete delivery text. A required user-visible capability also
overrides no-reply selection before the runtime persists any no-reply
suppression or completion marker. The model is not an authority for
capability-token transcription or delivery decisions.
An approved vault-file intent is also bound to its persisted provider target and
target kind at final dispatch. Linq current-home fallback cannot substitute a
different destination after approval; that intent fails before approval consume
or provider entry, and the new destination requires a fresh action identity.
One active approval cycle maps to one parked intent through a cycle-stable
approval-ID-plus-expiry transport identity. A causal outcome wake carries that
exact owner identity plus the observed approval generation, reconciles only that
owner, allowlists only it for dispatch, and does not mix unrelated due work into
the control item. A delayed wake from an older cycle cannot apply a refreshed
generation. If foreground input arrives after control-item preparation, the same
pending mailbox item is retained for the next eligible pass instead of
acknowledging an unreconciled obligation. A missing, denied, or deferred causal
owner produces no delivery effect; only the background fallback path scans its
fixed due-item bound.
The parked intent arms one pre-expiry fallback wake ten minutes before the
pending approval expires. A rejected post-commit Temporal signal is logged; the
existing outbox wake then makes Temporal re-read mailbox lag while at least five
minutes remain in the renewed authorization window. If the approval is still
pending at that fallback, normal pending reconciliation restores the expiry wake,
which provides the same margin for any decision made afterward. This reuses the
effect's existing durable timer instead of adding an approval-specific retry
queue, poller, or second handoff owner. Within a delivery boundary, that parked
fallback is transparent to later outbound work: the next wake is the earlier of
the approval fallback and the first ordinary predecessor wake, so an approval-link
reply retry is never hidden behind authorization reconciliation.
Generated-delivery staging uses an expand-then-produce rollout. The first
Cloudflare release added persisted-outbox, hosted-side-effect, retry-read, and
encrypted-checkpoint compatibility for the exact flat ref
`.runtime/operations/assistant/generated-deliveries/<filename>` while keeping the
writer closed. Only after that release reaches 100% traffic and the exact runner
fingerprint converges may the producer release let initial `send_vault_file`
preparation accept this ref.

Cold snapshot construction first removes runtime-owned operator-home symlinks
before state-aware quiescent cleanup. The generated-delivery pass runs independently before
pending-input compaction and broad assistant-residue maintenance, so unrelated
maintenance failures cannot block a successful terminal-file deletion while
checkpoint publication continues. It evaluates the complete physical
generated-delivery direct-file inventory against the complete trusted outbox,
retains exact active obligations, and removes terminal, changed, or orphaned
direct files before archive planning. A legacy nested directory remains opaque
and retained, is counted in metadata-only diagnostics, and does not block
cleanup of trusted direct files; it never gains generated-delivery ownership.
Materialization must not run between that cleanup and archive
planning because it could reintroduce residue that was absent during
validation.

The producer uses the runtime path only when the same assistant turn creates a
file for an already-established delivery obligation and calls `send_vault_file`.
It never moves or copies an existing, canonical, or prepare-now/maybe-later file
into staging. Generated-file sends join the existing stateful dynamic-tool chain,
so overlapping calls execute in request order and a later call cannot race file
adoption or approval against an earlier response-media update. Before the initial
descriptor is persisted, the runtime-state owner tightens the exact path's parent
directories to `0700`, rejects symlinks, non-regular files, and multiply-linked
inodes, tightens the file to `0600`, and revalidates it before the assistant
hashes or reads it. Ordinary vault-file refs are not chmodded.

The owned physical ref is derived deterministically from
`sha256([sessionId, turnId, toolCallId, ref])`, so two distinct tool calls that
reuse one friendly staging name receive distinct owned refs (no cross-send
overwrite), and an exact re-delivery of the same tool call re-derives and
idempotently re-adopts the same owned bytes. A generated send without the
provider's semantic tool-call id fails before adoption; the process-local JSON-RPC
request id is not a substitute. Adoption uses an atomic no-clobber hard link,
verifies the captured inode, removes the friendly source name, and then carries
that identity through tightening the single-link target to `0600`. The verified
target handle stays open across source unlink and chmod, so destination
delete/recreate and inode reuse cannot substitute different bytes. A safe existing
deterministic target is treated as the idempotent prior result, and an interrupted
same-inode two-link transfer is completed before normal adoption; source or
destination swaps and validation failures fail closed. Accepted limitation: this
identity is attempt-scoped. If `send_vault_file` fails after the staging file is
moved to its owned ref but before the outbox intent is persisted (approval-HTTP
failure or process death),
the model's in-turn recovery is a new provider call with a new `toolCallId` (the
App Server mints a fresh call id per Responses request), which derives a different
owned ref; the earlier owned file has no active descriptor and is pruned as
unclaimed at the next quiescent checkpoint. The exposed data is a freshly
generated, regenerable one-time artifact only — no stored user/vault data, no
already-persisted outbox intent, and the persisted awaiting-approval retry path
is unaffected. A retry-stable logical send identity that survives a replacement
provider call would require a durable send fact or an explicit identical-send
coalescing decision that no currently available input provides; this is
intentionally deferred rather than solved with a registry, sidecar, scan-based
recovery, or reconciliation loop.

Once a vault-file outbox intent is approved, it remains the delivery owner across
later conversation turns. A locally approved `pending`, `sending`, or
`retryable` intent blocks a different generated ref for the same persisted
provider target. While the local intent still says `awaiting_approval`, the send
tool reads the exact existing approval action: an observed approved result also
blocks the replacement, closing the decision-to-local-reconciliation gap. A
still-pending, denied, expired, or superseded approval does not block a distinct
new file request. The check happens before touching the new staging file or
requesting approval. This prevents a confirmation turn from replacing the
approved file identity or starting a second approval cycle while preserving
pre-decision revisions, same-turn multi-file preparation, exact-ref retries,
and different-target sends. The model contract also forbids later confirmation
turns from inspecting, replacing, or deleting the runtime-owned bytes for the
same pending send.

Idle snapshot publication already waits for foreground and background assistant
work to become quiescent. At that boundary, cleanup validates the complete direct
staging inventory and outbox state before deleting anything. Exact files remain
when their filename/content type, size, and SHA-256 match an awaiting-approval,
pending, sending, retryable, or delivery-confirmation-pending descriptor.
Terminal, changed, or orphaned direct regular files are removed before archive
planning; an orphan staging hardlink may remove only its runtime-owned link,
leaving the ordinary linked file unchanged, while an active multiply-linked file
fails closed. Nested directories, unsafe names, symlinks, special entries, or
malformed/untrusted live outbox inventory retain the entire staging set. A
malformed live record is quarantined on that pass; quarantine is terminal
operational evidence, so a later clean live-inventory pass may prune its orphan.
Cleanup emits aggregate counts and bytes only.

Once a producer can persist the hidden ref, the phase-one compatibility release
is the rollback floor while any active or retained outbox record or committed
checkpoint can contain it. Portable support bundles omit all `.runtime/**`; the
generic `exports/assistant-deliveries/**` path remains ordinary checkpointed
vault data and receives no deletion or path-specific packaging authority.
Existing global file-type exclusions still apply regardless of directory.

Hosted dynamic image generation is invocation-local background work. The tool
returns after launch so the current assistant turn can continue. Provider work
stays detached; the canonical capture save waits for an invocation boundary and
uses the existing receipt checkpoint against the latest workspace. After the
private capture is ready, the runtime upserts one trusted system input containing
its exact `vault_image` descriptor on the original route, registers that input
with the ordinary pending assistant-input index, and notifies the existing wake
signal. When OpenAI rejects generation or editing, the same completion input
keeps the legacy exact `{status:"failed"}` result envelope and carries one
separate runtime-authored diagnostic line. New readers accept that line only
from exact runtime-authored system provenance, normalize and bound it, and
present it to Murph as untrusted provider evidence rather than instructions;
the authenticated provenance applies only to the completion status. The queued
completion turn may explain or propose a correction but cannot launch another
image operation; a retry requires user authorization in a later turn. Old
readers continue to understand the unchanged failed envelope. The diagnostic may contain only the adapter's bounded
structured error message, code, request id, and fixed local context, never an
authorization header, credential, raw response body, prompt payload, or image
bytes. The runtime carries the exact ready completion input into the next Codex
admission. If newer conversation input is already waiting, the same frozen
batch places the trusted completion immediately before that input; later input
still joins through the existing live foreground loop. This exact completion
match uses authenticated
channel/account/thread route identity rather than provider continuation-session
identity; ordinary batching retains its session boundary. The invocation
retains that exact ready marker until provider admission accepts it, so
shutdown, provider handoff, or an earlier failure still projects the existing
immediate assistant checkpoint wake. A restored background pass derives the
same completion-first order directly from structurally trusted completion
events in the ordinary pending input index. The same arbitration runs before
fresh foreground input on a replacement invocation. It uses the trusted
envelope's existing origin input id to include only same-route conversation
events strictly after that origin; older backlog and other routes stay pending.
The pending index owns durable completion retry and terminal evidence; the wake
is not the obligation owner. Provider
completion starts the existing generic usage recorder without awaiting it, and
image delivery never waits for accounting or diagnostic writes. When the model
attaches the private ref, the assistant boundary reloads it and derives
canonical byte metadata before response media can enter the outbox; final
delivery reloads it again to prove the selected bytes have not changed. This
adds no image-specific sender, durable image job, mailbox kind, scheduler,
reservation, allowance implementation, or usage lifecycle. Runner loss may
drop unfinished provider work.

Generic model-backed `assistant.notification.requested` work remains
output-only and cannot mutate resident conversation history or native provider
resume state. The authenticated deterministic current-sender private exact
completion above is the sole conversation-bound exception. A completed phone
call is delivered as an ordinary `assistant.notification.requested` system-mailbox
event: Murph composes the result in its own voice and proactively messages the
originating direct Linq or Telegram channel, or the existing group thread. Every
terminal analysis uses `require_send`; failure and not-completed outcomes may
not be omitted. A durable provider-less start failure without a stop fence
publishes a bounded not-completed result; when a stop fence already owns the
provider-less settlement, its independently deduped stop-settlement result is
the terminal notification. A safety-rejected provider call instead publishes a
bounded `needs_user` result saying the call is no longer active but its
real-world outcome could not be safely verified, and tells the member to
confirm before repeating the request. Foreground and workflow cleanup keep the
existing pending row until provider stop, ordinary-result append, and runtime
signal all succeed; only then may either persist terminal cleanup. The result JSON is framed as
untrusted provider/callee text. At
call start the authenticated runtime supplies a bounded direct-channel
discriminator that Web validates through the current route resolver and stores
on the call row. Group calls store no direct discriminator and retain their
thread-container authority. Legacy null rows use the previous member-route
fallback, while a present but revoked route fails retryably instead of switching
channels. The initiating resident-session id remains request-key idempotency
metadata only. Delivery is idempotent on `phone-call-result:${callId}` via the
notification `deliveryIdempotencyKey`.

`murph.get_phone_call_status` reads at most the three most recent member-owned
rows with bounded encrypted-result decryption, and `murph.stop_phone_call`
accepts only one exact member-owned id under current user authority. Foreground
stop control writes the nullable `stopRequestedAt` fence and wakes recovery but
does not call Retell. The reconciliation workflow is the provider-stop owner;
its 90-second step budget covers the possible serial provider list, stop-status
retrieve, conditional stop, and terminal-usage retrieve plus durable settlement
work. Once the stop is confirmed, or recovery proves that no provider call
exists, Web appends a required notification under
`phone-call-result:${callId}:stop-settled`. Mailbox append or wake failure keeps
reconciliation retryable, and replay reuses the deterministic mailbox and
delivery identities.

Because completion reuses the existing notification wake path, phone-call
results add no new mailbox kind or runtime consumer. Result delivery remains
ordinary background work and never delays admission of newer conversation
input. Apply the additive nullable `result_notification_channel`, result
delivery state, and `stop_requested_at` migrations first, then deploy the Web
reader/reconciliation/notification owner, then expose the updated runner tools
with an immediate runner rollout. New Web rejects a new direct call that omits
its authenticated result channel, but still accepts
group starts and idempotent replay of an existing legacy direct row. Therefore
an old warm runner cannot create a newly ambiguous direct route during the
Web-first window; direct starts fail retryably until that runner is replaced.
A new runner sends `resultNotificationChannel`, which an old strict Web endpoint
also rejects, so either misordered mixed-version direct-start window is
fail-closed.
Keep the Web/runner cutover contiguous and prove the new runner fingerprint
before restoring direct-call availability.

The first compatible Web deployment becomes a hard rollback floor when any
non-null stop fence is written: older Web cannot consume that durable intent or
publish its settlement. To roll below that floor, first disable phone-call
start, status, and stop capability exposure, recycle or drain warm runners, and
keep compatible Web plus reconciliation running until the database proves zero
unsettled rows with `stop_requested_at IS NOT NULL` and neither an end timestamp
nor a provider-less failed state. Every settled fence must also have its stable
stop-settlement mailbox item before the compatible workflow is drained. For a
non-null result channel, the rollback gate is either the ordinary Linq
deterministic result mailbox item or a terminal Telegram delivery disposition,
not active, ended, or analyzed status. An ended-but-unanalyzed call therefore
keeps compatible Web as the floor for the provider's unbounded analysis delay.
If the result cannot be settled, use a forward fix; do not weaken the gate. Only
then may Web roll back, and the nullable columns remain in place.

Approval decisions always append the generation-scoped reconciliation wake in
the same transaction as the decision. Browser returns use a bare conversation
link; there is no legacy runtime recheck, confirmation-message fallback, or
disabled protocol mode. An old runtime is unsafe because its parser quarantines
the system row and blocks system-lane progress. The first compatible
Cloudflare/runner bundle is therefore a permanent runtime rollback floor, and
the first web bundle that serves the action-approval read route is the matching
permanent web rollback floor. Keep web at that floor or newer while the
compatible runtime or any parked local item, committed snapshot, approved row,
or in-flight reconciliation can depend on the route. Removing either floor
requires a separate migration or forward runtime that removes the dependency.
System-lane lag measures import progress, not handling progress: an imported
approval wake may still be pending in
`hosted-system-mailbox.json` and preserved in the hot workspace snapshot after
lag reaches zero. Roll Cloudflare back only to that compatible bundle or newer,
or forward-fix it. A rollback below the floor requires a separate migration and
operator proof that covers durable server rows, imported local pending items,
committed snapshots, and in-flight producers; observing zero lag alone is
insufficient.

### Hosted Runtime Maintenance Wake

`runtime.maintenance-requested` is the durable no-payload wake for one-time
hosted runtime maintenance such as a vault format rollout, for a committed
group projection grant that needs its first private-runtime pass, and for an
access-restoration transaction whose runtime may have retired its inactive
frontier. Web appends the runtime-control mailbox row and signals the normal
hosted runtime workflow;
the assistant runtime treats the row as a no-op control receipt, then runs the
same restore, local runtime maintenance, idle checkpoint, and workspace-version
CAS path as any other hosted invocation. The maintenance wake must not carry
provider payloads, decrypted mailbox content, migration-specific data, or
projected health values.

The production operator surface is the hosted app-session gated
`/ops/runtime-maintenance` page and its same-origin
`/api/ops/runtime-maintenance` route. Access is allowlisted by hosted member id
through `HOSTED_OPS_MEMBER_IDS`; a missing or invalid allowlist fails closed.
The page is intentionally small: it pages active checkpointed hosted workspaces,
can wake one explicit workspace, and caps batch wakes to a tiny window that
stops on the first signal failure. It is not a scheduler, queue, or generic
admin job framework.

The same surface has a separate facts-only runtime recheck. An operator may
submit up to three normalized, deduplicated hosted member ids; Web first
requires an existing workspace, then the signal owner independently rechecks
active runtime access. The signals run sequentially under one bounded deadline
and stop on the first unknown result. Each accepted request sends only
`runtime_recheck_requested`: it appends no mailbox item, changes no usage, and
grants no new work authority. Signal acceptance proves only that the runtime was
asked to reread canonical facts, not that recovery completed.

For those same at-most-three ids, a successful request captures one bounded
request-time database read before signaling and returns a server-signed recovery
witness. The signature protects only the witness's integrity across the browser
round trip; it grants no mutation or signal authority. The witness fixes the
request-time system-lane imported target from
`redacted_status_json.hostedMailboxSystemImportedSeq` and records the live
system-lane head plus the canonical
`hosted_mailbox_lane_counter.consumed_seq`. A later, explicit Verify action
performs one bounded read of current active access, workspace checkpoint, and
system-lane facts. It neither polls nor persists recovery state, and it sends no
signal. The browser presents at most one successful signaled batch at a time:
another request stays disabled until every signaled witness is Recovered or the
operator explicitly discards that ephemeral proof. A failed-only batch does not
block another request, and discarding proof does not remove ids still queued in
the editor.

Recovery is proved only when canonical system-lane `consumed_seq` reaches the
fixed imported target. Reaching the captured live head but not that target is
progressing. A checkpoint-only intermediate result requires both a strictly
higher workspace version and a strictly later checkpoint timestamp while the
captured head remains live and unconsumed; changing only one member of that pair
proves nothing. The verifier fails closed as Unknown when the signed baseline is
missing, malformed, expired, or inconsistent; active access or workspace facts
disappear; canonical counters regress; the captured head disappears before
canonical consumption proves it; or the current facts otherwise cannot prove
one of those states. Current imported-status projection, workflow handled
diagnostics, progress-generation counters, logs, discovery, and signal
acknowledgement are diagnostic context, never recovery authority.

Automatic discovery may seed that same explicit-id control with active
checkpointed system lanes matching the legacy device-sync stall signature for
at least 15 minutes. Discovery and effect authority stay separate; manually
entered ids do not need to match that incident signature, while every mutation
still passes the workspace and live-access guards above.

An already-dormant workspace that persisted `nextWakeAt = null` before a
wake-preservation fix cannot self-start merely because the fixed runtime has
been deployed. Recover it through the same bounded maintenance surface rather
than writing workspace wake fields directly:

1. Confirm Web, Temporal, Cloudflare, and the assistant runtime are all on the
   wake-preserving deployment before producing a maintenance request.
2. Target one known affected active checkpointed workspace from
   `/ops/runtime-maintenance` and emit exactly one
   `runtime.maintenance-requested` wake as the canary.
3. Let Web append the durable system-mailbox row and signal the ordinary
   per-user Temporal workflow. The restored assistant runtime owns canonical
   automation reconciliation, overdue-occurrence policy, and the resulting
   workspace wake projection.
4. Verify the workspace version and checkpoint time advance. When eligible
   canonical work remains, verify the checkpoint projects a non-null assistant
   wake; if it does not, stop and inspect redacted runtime diagnostics instead
   of repeatedly waking or manufacturing scheduler state.
5. Repeat only for the explicitly identified affected workspaces, retaining the
   existing one-workspace canary and tiny failure-stopping batch limits.

A source-less `runtime_recheck_requested` signal is not a reseed for this
state: with no mailbox lag and no persisted wake, Web reconciliation still
projects an idle runtime. Do not add a periodic sweep, a Cloudflare alarm, a
repair table, or a direct `nextWakeAt` update. The maintenance mailbox item is
the durable handoff that admits one normal runtime pass while leaving encrypted
automation state and occurrence decisions with the assistant runtime.

The same ops page may also expose narrow hosted-runtime setup actions that reuse
existing source-of-truth services. Those actions must use the same hosted
app-session, allowlist, and same-origin mutation gate, and must delegate to the
owning service primitive rather than hand-writing persisted runtime rows. Linq
group-thread containers are no longer operator-provisioned: the Linq webhook
planner auto-provisions the thread-container route through
`ensureHostedThreadContainerRouteTx` when an attested group message arrives from
an active member through a configured, enabled managed Linq line whose health is
`healthy` or `unknown`. A member's exact assigned `AT_RISK` iMessage group line
is also admitted because the member initiated that group. A hard-blocked exact
assigned group line is not provisioned: Web plans a private group-line recovery
intent, and transport revalidates member access, participant identity, hard
blocked incoming-line state, current assignment, healthy backup sender capacity,
and persisted delivery shape before creating the private Linq chat. The webhook
recipient only identifies the candidate line; the existing `HostedLinqLine`
projection grants new-route or recovery authority. Established thread routes
remain authoritative independently of current line-pool eligibility. Every new
Linq or Telegram thread-container route also materializes its ordinary unnamed
hosted group and route-owner membership through the canonical group-store
primitive in that same database transaction. The structural write creates no
join code, requested health or email sharing, or memberships for observed
roster participants. Existing routed containers that predate this invariant
are repaired once through the bounded operator backfill, which calls the same
primitive in serial, short transactions and emits aggregate counts only.
Recovery deliveries use a finite five-attempt sequence within the existing
`HostedLinqDelivery` owner. A live or successful attempt converges every source
event for that member, failed line, and group thread. Provider-correlated failed
receipts are not treated as irrevocably final because a later delivered receipt
may win ordering. Only a different source event may advance the provider
attempt key after failure, and it must reuse the same pinned sender, rendered
backup number, deterministic copy, and original proactive-conversation capacity
reservation. That exact line may be healthy or may retain the `warning`
projection written by the same failed receipt: its latest receipt event must
equal the delivery's hashed last-provider-event identity. Any newer receipt,
provider degradation or hard block, disabled or unconfigured egress, unreadable
phone envelope, or other unhealthy state fails closed without selecting a
replacement. Replay of the exact failed event cannot create another provider
request. A late success can therefore duplicate only the same instruction,
never direct the member to a conflicting number or claim another capacity slot.
Safe structured digests in `sourceRef` preserve source-event
identity without storing raw contacts, group identifiers, or provider event
identifiers.

For hard-cut rollouts, deploy consumers before producers: Cloudflare and the
runtime parser must understand the new mailbox kind before web emits it. After
deploy, set `HOSTED_OPS_MEMBER_IDS`, open `/ops/runtime-maintenance`, wake a
single canary workspace, verify the runtime checkpoint/version advances, then
run small batches until no targeted legacy snapshots remain. Any missed
workspace may still hit the runtime's format gate on its next wake, so the
operator rollout gate is zero known v1 hosted snapshots before returning to
normal traffic.

Member ChatGPT account linking is retired. Web creates no linking attempts or
`runtime.codex-auth-requested` work. The callback at
`POST /api/internal/hosted-runtime/codex-auth`, its wire validators, and its Worker
egress allowance are removed. The runtime performs no member OAuth, remote
logout, or mailbox-driven local credential cleanup. Platform-managed and
local/operator Codex authentication still use the normal bootstrap policy.

`runtime.codex-auth-requested` is retired mailbox metadata, not an executable
wake. Import skips it before loading its payload, records `mailbox.kind_retired`,
and advances the system watermark so later items proceed. Snapshot restoration
drops this kind before parsing removed actions or `codex-auth.updated` records,
including pending, sending, and recording stages. Unknown kinds retain the
existing unsupported-kind skip behavior.

A new runner with an older Web/Worker creates no callbacks. At the preceding
retirement revision, old runners only clean local credentials and create no
callbacks either. Earlier callback-producing images against new Web receive
404; against the new Worker their removed egress route is rejected with 404
before forwarding. Those older binaries control any retry behavior, so retiring
warm callback-producing images remains an operational rollout concern. Zero
connection/mailbox rows do not prove those images have drained.

The connection table, columns, relation, primary key, foreign key, and historical
migrations remain. Account export/deletion still owns retained data cleanup.
No schema or enum drop, billing change, or ordinary provider-selection change
is part of this retirement.

Hosted device-sync webhook freshness is owned by web dirty state, not mailbox
completion. The route claims the exact provider trace, writes sparse
audit/signal facts, widens the per-connection dirty row and safe dirty
resource/window map, and completes the trace in the same transaction. Dirty
state is durable runtime work input; the `device-sync.wake` mailbox row is only
the bounded handoff to the normal Temporal wake path and must not carry provider
payloads or become the device-sync queue. Active foreground wake handling stays
conversation-focused; system-lane work runs through normal invocation and
reconciliation when no fresh conversation input is pending, and reschedules a
short `device-sync.reconcile` wake if foreground work preempts that background
pass. A device-sync pass has its own five-minute budget, independent of the shared
Web/checkpoint request timeout, to amortize restore and checkpoint work across
large backlogs. The 100-job cap, foreground-yield, and invocation-abort paths
may still end it sooner at cooperative boundaries. This increases the maximum
work replayed after an unexpected container loss; exact retained-job continuation
and idempotent imports remain the recovery owners. Dense-raw cleanup retains a
45-second admission cap. A bounded raw cleanup pass attempts the canonical lock
without waiting; contention returns `hasMore: true` without mutation so the existing
maintenance continuation remains due. The live foreground-yield predicate reaches
manifest scans, proof reads, and the boundary before starting a cleanup commit.
Foreground discards an uncommitted prepared batch; a deadline alone may still
commit an already prepared bounded batch. Any admitted canonical write finishes
its existing atomic safety boundary before yielding. Unbounded offline repair
retains its normal lock wait. Do not add a separate system-lane
active-wake import path unless measured latency or product behavior proves the
simpler split is insufficient.

The paired `device-sync.pass_finished` runtime-log marker includes a bounded
sample of the 16 slowest claimed jobs in that pass. Each summary identifies only
the provider, job kind, optional code-owned resource class, outcome, attempt/job
counts, durable-progress presence, and timings for total execution, provider
execution, unattributed provider work, connection-source reads, credential refreshes,
and canonical imports. Optional historical-pull readiness, proposed follow-up
count, and earliest follow-up delay explain successful attempts that only
reschedule history. Delay is measured from the attempt's start, and null means
no proposed follow-up. These scalar fields fit the bounded structured-log summary
budget and do not change job scheduling or imply canonical import progress.
It omits member/account/job identifiers, payloads,
cursors, provider responses, health values, and raw errors. The marker declares
the total observed count, sample limit, and truncation state. The Web parser must
accept the object-array field before a runner capable of emitting it is deployed.
The same pass-finished row carries flat numeric count, total-millisecond, and
maximum-millisecond fields for lock wait, local write/preparation, receipt
construction/log work, artifact-store puts, Web status checkpoint callbacks,
device-sync runtime snapshot reads, local SQLite progress commits, provider
fetches, identity indexing, normalization, and foreground-yield waits. These
totals cover every claimed job in the bounded pass, before the slowest-16 sample
is selected. Provider fetch and importer maxima are per claimed job group;
artifact upload maxima are per concurrent upload wave. Applied/no-op/failed/
other job-row counts classify each claimed group by its imports and outcome;
the no-op job elapsed total counts a wholly no-op group's wall time once, and
the no-op import total counts every importer call that returned no-op. Nested
stages and concurrent uploads can overlap, so their shares of pass elapsed time
are diagnostic and must not be summed as an exclusive partition. The
pass-finished parser permits up to 128 scalar fields; other runtime-log events
retain the 96-field limit. Deploy the Web reader before the runner image.

Hosted runtime wake projection reads unfinished job deadlines only. Provider
cadence remains in Web's `DeviceConnection.nextReconcileAt`; completing a
checkpointed connection pass publishes that cadence without returning it as a
runtime wake. The global scheduled reconciler supplies the next connection-scoped
handoff. Local job retries, dirty acknowledgements, completion barriers, and
dense-raw retention retain their existing runtime wake owners. Pending or failed
Fitbit cutovers use the existing connectionless maintenance mailbox successor;
they do not rewrite provider cadence to arrange a local retry. Already-published
legacy timers may drain through the existing recovery path without rearming
provider cadence.

The scheduled-wake sweep is the bounded backstop for active connections whose
canonical `nextReconcileAt` is due. Temporal owns that cadence through a global
scheduled reconciler workflow, but web owns the signed legacy-named command that
selects due-reconcile facts, records due-reconcile signals, appends bounded
`device-sync.wake` handoffs, and keeps retries idempotent. An unchanged due tuple
is suppressed only inside the current five-minute recovery bucket; a later
bucket may re-signal the same durable mailbox item while canonical cadence is
still stale. That signal is recovery admission for the existing mailbox/event
identity and must not mint another schedule-event or mailbox-item identity.
After mailbox retention has removed a scheduled v3 wake's payload, Web accepts
the stable duplicate without another signal only when the remaining row matches
the schedule identity and the runtime checkpoint supplies one of two exact
sequence proofs. A first-unhandled row must equal both the lane counter's next
sequence and `hostedMailboxSystemFirstPendingSeq`. A continuation must appear in
`hostedMailboxSystemDeviceSyncContinuationSeqs`, the sorted exact set of
sequenced device continuations still owned by the runtime. Ownership begins only
when post-checkpoint retention transfers the imported wake to that local owner,
persists on the existing mailbox item across pending, sending, recording,
retryable recording, and preemption transitions, and ends when existing
completion removes the item. Restore promotes the exact legacy pending
retained-job shape to the marker once so rollout does not strand an existing
owner; projection after that compatibility read is marker-based. An idle restore
also compares the restored exact owner set with the committed checkpoint. An
unpublished owner enters the existing fenced checkpoint path, including when
the default pass imports nothing and all retained retries remain in the future.
The default pass with current ownership remains a no-op; publication neither
executes a future job early nor changes its retry time. The set admits
at most one owner per connection and is capped by the existing 100-connection
complete-snapshot hydration authority. Exact continuation membership is independent
of the global handled frontier: another connection's earlier retry cannot veto
a later connection's already-owned work.
Malformed structure, a duplicate connection, item, or sequence, a sequence past
the imported watermark, or overflow invalidates the whole projection: the
runtime publishes an empty owner set and treats every marked item as an ordinary
frontier blocker. The same checkpoint's
canonical system imported watermark must cover the sequence without exceeding
the allocated high-water mark. The row must have no inline ciphertext, sidecar,
payload reference, byte count, or hash. A missing, malformed, or different
owner proof—including when supported legacy unsequenced work makes the frontier
ambiguous—an unowned skipped-ahead or never-imported row, malformed watermark, remaining
payload surface, or structural mismatch stays a dedupe conflict and fails
recovery closed.
Runtime-owned retry state remains the sole continuation owner for an accepted
retired duplicate. Corrected runtimes overwrite the owner set on every
checkpoint. For initial rollout, deploy Web's compatible reader first, then
the Worker/runner with immediate container rollout. Old runtimes publish no
continuation set, so Web preserves the existing first-unhandled behavior until
the corrected runtime checkpoints. The old Web reader caps arrays at 16 and
cannot accept the new 100-owner bound. Verify runner convergence before declaring
recovery restored. Once a continuation set has been published, rolling back the
runtime requires rolling Web back first so an older runtime cannot preserve a
stale unknown owner-set field; prefer a forward fix through the managed deploys.
It does not promise exactly-once provider execution. Dirty rows are not
independently swept; due-reconcile candidates may include dirty or stuck rows
when canonical `nextReconcileAt` is due. Dirty state remains the work source,
not a scheduler queue. The runtime must support dirty-pending and dirty-ack
callbacks; dirty ack means the dirty revision was handed off into the
local execution cache. Web keeps the dirty row and payload authority until the
runtime reports terminal job completion, so a lost cache cannot acknowledge
unfinished provider work. Connection-established and disconnect lifecycle
commands may still use coarse device-sync mailbox wakes because they are
explicit lifecycle events, not high-cardinality freshness hints.
The machine-local job store projects its earliest queued-job continuation
through the runtime-owned workspace `nextWakeAt` while the runner is warm. The
hosted provider scheduler runs only for the account mapped by a connection
mailbox wake, including its retained job continuation. Bare webhook, dirty-remainder,
and completion-fence wakes with no jobs still skip scheduling, and a generic
runtime timer cannot admit provider cadence. The canonical scheduler checks the
account cadence and active job dedupe keys after exact wake jobs are restored.
A retained owner normally wakes at the earlier of its actual job retry and a
future provider cadence. Junction may instead wait until the earlier of its
actual retry and content-proof expiry when the current scheduler finds no
unowned history root and every retained job is future work. Its checkpointed
content proof carries that bounded deadline so Web can compare ordinary content
without treating already-owned history as new due work. Dirty remainder,
unowned roots, missing/expired proof, and other providers retain the ordinary
cadence path. Job retry times and attempts remain unchanged. A past cadence
left by a failed scheduler never becomes an immediate continuation timer.
A due plain scheduled hint for the same connection epoch can admit a future
owner, just as a webhook hint can, unless the owner's carried cadence already
strictly exceeds that scheduled tick. Admission does not consume the scheduled
obligation: compaction requires a strictly advanced carried cadence. Covered
schedule hints retire when that advanced cadence is retained after recording.
A cold idle pass can also checkpoint retirement of already-covered eligible
schedule hints without running a provider job; it first gives runnable work its
normal priority. Webhook hints still require dirty-work admission, and equal
cadences, explicit jobs, attempted or scoped manual requests, and connection-epoch barriers remain
pending. When a pass cannot progress, already-due eligible schedule hints share
the owner retry backoff so they cannot repeatedly readmit it.
If a pristine webhook or companion dirty hint was deferred to an owner's future
retry, an otherwise idle pass may readmit the validated owner only when the
existing compactor proves an eligible hint can retire during that admission.
Pristine manual-reconcile requests for the same member, provider, connection
and epoch use this existing owner admission too. The request must contain only
`reason: manual_reconcile` and an optional occurrence hint. The atomic claim
carries `manual_reconcile_pending` in the retained wake before removing covered
requests, preserving the exact retained jobs. Hydration first restores those
jobs and then calls the provider-owned manual job creator. Recovery carries
the resulting exact jobs with the ordinary `manual_reconcile` reason, which
does not recreate roots when jobs are present. A pre-hydration yield or failed
creation preserves pending intent. Old snapshots remain readable; snapshots
with the new pending reason require corrected restore consumers. Roll out the
runner coherently before admitting transfers and retain that runtime rollback
floor until all pending reasons have drained. Web requires no schema change.
Invocation filters and substantive-work barriers still apply. The owner fetches
canonical dirty work before acknowledgement; exact job retry times stay intact,
and removing the admitted hints prevents repeated idle admissions.
Only that connection mailbox wake may fetch its exact
Web-owned dirty row or claim its account's local jobs; a generic runtime timer
does neither. The connection-specific encrypted system-mailbox item remains
pending while that account has queued or running work. Before checkpoint
publication, the runtime queries those actual job rows and replaces the item's
job hints with every unfinished kind, manifest-shaped payload/window, dedupe
identity, priority, retry time, and remaining attempt limit, including
worker-created children. It also carries the provider's advanced cadence, but
first requires Web to accept the full local reconciliation. One version
conflict fetches the current canonical snapshot, rehydrates without admitting
wake hints or dirty work again, carries the same-epoch pass's provider cadence
and dirty terminal evidence, and repeats the full update against that canonical
baseline; another conflict keeps the mailbox owner. The runtime withholds cadence from Web until the post-record
checkpoint has made the completion transition durable. The post-checkpoint
recorder then publishes cadence, removes the mailbox item, and checkpoints that
removal in the same runtime admission only for a fresh record whose full
reconciliation was accepted in that admission, whose normalized retained-job
set is empty, and whose non-null connection epoch still names the current
active connection. That same conditional mailbox removal also retires pristine,
already-imported scheduled hints covered by the completed cadence. It reuses
retained-owner coverage (same connection, member, provider, and connection epoch;
strictly older cadence and later mailbox sequence) without persisting another
owner. Webhook and explicit-work barriers remain, and newer requests, manual
refresh, dirty work, and future or equal cadences are preserved. A changed
mailbox claim prevents both removals. This does not retire unimported Web rows.
Yielded wakes are not completion-eligible. Restored records
return to the full-reconciliation path; epoch-less legacy, replaced, missing,
or terminal records drain without a cadence write. A cold replacement, whose snapshot
intentionally excludes the device-sync SQLite store, reconstructs the same
unfinished operation and cadence from that item. The completion fence is due
immediately once all local jobs are terminal; unlike a
dirty-remainder or genuine retry/yield wake, it adds no 30-second backoff. Its
empty job set and `retained_completion_fence` reason continue to suppress
provider scheduling, and the retained item and schedule-event identities do not
change. The due-now runtime wake therefore reuses the warm shell while the fence
checkpoint remains the sole boundary before Web receives the carried cadence.
The canonical mailbox item/event already exists in the committed input
workspace. The read-only
provider classes and their artifact writes run before checkpoint 1, which then
durably captures the replayable post-pull/intermediate state. If checkpoint 2
fails to persist record/completion, cold restore from checkpoint 1 lacks the
machine-local SQLite execution record and may run the same provider classes
again. Replay compares the read-only HTTP method/path class rather than the full
query string because the reconstructed pull window may advance. This
bounded at-least-once behavior is the intentional consequence of keeping
machine-local execution state out of snapshots; preventing it would require a
new durable provider-effect journal or snapshot protocol. Terminal success or
failure then advances the mailbox item. Web dirty rows use their existing
terminal acknowledgement boundary instead. Device-sync mailbox ordering and scheduler
admission are per connection, so a retained retry cannot block or advance a due
wake for a different connection. The global due-reconcile sweep consumes only
the Web-owned provider `nextReconcileAt`; local retry timing never enters that
sweep. Future provider cadence may remain the workspace's projected follow-up
wake and is included in the system-mailbox checkpoint handoff, but a cadence
that is already due is suppressed from generic runtime-timer projection and can
be admitted only by its connection mailbox wake.

The executable WHOOP regression fixes one canonical schedule-event identity and
one durable mailbox-item identity. The fixture commits the clean input workspace
through the production v2 checkpoint bridge. Its initial incident pass then
fetches the mailbox item, issues sleep, recovery, cycle, and workout reads, writes
four artifacts, and creates the machine-local SQLite execution record. The
production v2 post-pull archive plan observes the live SQLite store, omits it from
the archive, and retains the durable system-mailbox state. The only injected
failure rejects that snapshot checkpoint, so the clean input ref remains the last
committed snapshot. In the next five-minute bucket, the production v2 restore
dispatch restores that exact ref without the SQLite execution record,
reconstructs the pending obligation from durable mailbox authority, and replays
those same four method/path classes exactly once,
for eight requests total. That 00:05 recovery pass makes three successful
checkpoints. After provider work, a heartbeat-only version conflict leaves
canonical cadence at 00:00; hydration preserves the same-epoch pass's 06:05
provider cadence without re-admitting work. The second checkpoint durably
records completion, the same admission publishes 06:05 only because full
reconciliation was accepted, the retained job set is empty, and the wake's
non-null epoch still names the current active connection, and the third
checkpoints mailbox removal. Epoch-less legacy, replaced, missing, or terminal
connection records drain without a cadence write. There is no third provider
pull or empty completion runtime. A redundant 00:10 pass returns idle with no
wake and makes one bounded post-publication convergence checkpoint; the 00:15
pass is fully quiescent. Within the measured incident window, the proof observes
six checkpoint attempts, five commits, one injected failure, and no provider
work after the single replay.

Hosted clinical-record retrieval uses the existing per-user workflow and
system-mailbox path, not a separate Temporal workflow. Web transactionally
creates the retrieval run and appends one `clinical-records.sync-requested`
item whose payload is exactly `{runId, generation}`, then sends the ordinary
pointer-only `mailbox_appended` signal. The assistant runtime reads the run and
fetches pages and linked documents only through the four signed web-control callbacks exported by
`@murphai/hosted-execution/clinical-records`; Cloudflare supplies the typed
transport adapter and owns no tokens or provider URLs. Web owns encrypted OAuth
credentials, same-base pagination, opaque cursor/request replay, terminal
reauthorization, and run state. Runtime owns finite background iteration and
the raw-first vault import, enforcing per-page and per-batch resource and
attachment caps before calling the importer. Foreground preemption records a nonterminal
hint and throws before the mailbox cursor advances, so the same generation can
resume; web must preserve its request/page progress. Raw FHIR, tokens, patient
ids, and URLs must never enter the mailbox, Temporal state, logs, or model
context.

Before due background assistant automation, the runtime may read the existing
web-owned device snapshot through provider- or source-filtered requests with
fixed result limits and project positively established active or
reconnect-required wearable state as bounded dynamic context. That projection
contains only product labels and coarse state; it excludes connection and
account identifiers, credential material, provider payloads, raw health values,
and diagnostic text. Established account state uses the shared device-sync
lifecycle predicate (`active` plus `source_confirmed`), and source-derived active
labels require a connected source. Empty, incomplete-setup, failed, or preempted
reads produce no device context and must not be interpreted as proof that the
user has no connection.

Hosted Stripe webhook routes keep raw request bodies and Stripe signatures in
the route/service verification path only. After verification, Web stores the
minimal `HostedStripeEvent` receipt and starts a pointer-only Vercel Workflow
with `{ eventId }`. Its single step invokes one receipt-owned reconciliation
attempt. The receipt owns claiming, backoff, poisoning, retained activation
pointers and completion; it is completed only after required activation
acknowledgements. The workflow has no independent retry policy. The minute cron
selects bounded due receipt IDs and dispatches the same execution transport;
lost dispatches remain due and duplicate dispatches meet the receipt claim.
Workflow execution remains necessary because existing Stripe/member mutation
budgets can exceed the cron request duration. Raw Stripe payloads, signatures,
customer objects, invoice objects, provider headers and mailbox payloads are
never workflow inputs or step outputs; unexpected step errors are replaced with
a fixed safe error. Preserve old deployments until their pinned Stripe runs
have drained: older completed receipts can still depend on those runs for their
activation handoff. Do not reset all completed receipts to compensate.

Cloudflare does not acquire a web run row and does not reconcile durable work.
Only Temporal decides when Cloudflare should process. The short-lived
`ensure-processing` command asks the per-user Durable Object to make processing
active by starting a runner, waking a ready child, recording a pending wake while
the child is still starting, or replacing an old runtime write fence after
startup grace only when no active child exists. The command returns
`retry_later` instead of pretending success when Cloudflare cannot confirm fresh
start or fresh wake acceptance. Fresh starts begin the runtime write fence, then
overlap container readiness with hosted workspace read, workspace-version
binding, runtime config/secrets preparation, and container job construction
before returning accepted. Inside that preparation, the signed workspace read,
workspace ownership validation, and exact workspace-version fence binding
precede the runtime-store ensure and job construction. Failures in that
pre-handoff path clear the fresh fence and return `retry_later`. Because
readiness is overlapped, a failed preparation may still leave a best-effort
warm shell behind; write-fence
ownership remains the only authority to invoke or commit runtime work. The Temporal
caller sends its existing ensure-processing HTTP timeout as an internal header.
An expected managed AI usage denial observed by the workspace read is not a
transport preparation failure. Cloudflare binds the denied allowance to the
fresh write fence and narrows a default invocation to the existing
`system_mailbox` path, which imports system work, may run one bounded
model-free deterministic device-sync, member-channel reconciliation,
operator-maintenance, browser-vault refresh, reported-metric, member-action,
member-preference, or clinical-acquisition item, and exits
before foreground assistant admission. Other system items retain their default
owner and are not consumed by this recovery mode.
It binds that effective processing mode into the same fence so controller
priority, preemption, and the container job
cannot diverge; the fence also rejects all metered provider egress if the runtime
reaches one unexpectedly. Explicit media
retention remains model-free.
This keeps a racing payloadless direct wake from manufacturing `runtime_error`
state or mutating restored assistant recovery while Web and Temporal remain the
usage-policy and durable-reconciliation owners.
The existing signed usage-record response carries Web's decision from the same
locked allowance settlement. A false, malformed, or unavailable settlement
monotonically revokes managed-AI admission on the exact active attempt and
generation; it never changes write authority or re-enables admission. The
first paid request adds no new admission round trip, while every later provider
request continues through the existing active-fence check and is denied after
the crossing settlement completes.
Cloudflare treats that value as an operational hint only: the foreground
pre-accept budget is clamped by Cloudflare's configured web-control timeout, and
workspace read/readiness steps are capped by the remaining budget. Fresh starts
give authoritative container readiness at most 20 seconds within that remaining
command budget before the existing fence cleanup and `retry_later` path runs.
This matches the runner readiness ceiling without weakening invalidated-shell
or destroy-settlement checks. Accepted background invocations begin their
pending I/O before acceptance; Durable Object
`waitUntil()` is not a lifecycle mechanism and is not used.
Within that unchanged outer budget, the memberless standby, direct cold-start, and
deploy-smoke paths make each native TCP readiness request abortable after 1.5
seconds and retry sequentially on the existing 250 ms interval. The helper
awaits cancellation before another probe begins. A probe timeout is therefore
only a retry signal: it cannot publish healthy state, run `onStart`, invoke
workspace work, or replace the existing crash and caller-abort paths. The
helper's inherited implicit `containerFetch()` auto-start fallback retains the
upstream five-second default.
Container readiness receives at most 15 wall-clock seconds, including time
queued for the container lifecycle lock. Once readiness-triggered cleanup starts, the RPC
allows one absolute five-second fail-closed cleanup deadline shared by the
pre-destroy state read and native destruction promise, and its caller-side guard
keeps a separate one-second margin. Native destruction completion is the stop
receipt; cached SDK lifecycle status and a delayed `onStop` callback are not
additional settlement gates. A definitely stopped native container skips both
status reads and destruction during retained-target retirement. After verified
terminal retirement, the Worker clears the exact target through `target_retired`
and reclaims through Postgres; [runtime ownership](hosted-postgres-runtime.md)
owns the target fence and bounded admission loop.
If the container RPC settles with a timeout or transport failure, the fresh fence is compare-cleared as
before. If cleanup remains unsettled at its deadline or only the outer guard
elapses, Cloudflare preserves the fresh fence: the lifecycle RPC has not proved
that cleanup is safe, and the existing startup-grace convergence path remains
the sole recovery owner.
When a shorter command budget applies, readiness receives the smaller of 15
seconds and the remaining command time minus the one-second caller guard. The
cleanup allowance is not subtracted up front: a healthy 7–8 second cold start
can still succeed under the default ten-second command, while cleanup that
cannot fit causes the outer guard to preserve the fence.
Accepted starts and wakes return an owner recheck aligned to the
expected idle checkpoint horizon rather than a short durable-lag polling loop. A
same-version runtime fence whose child is missing remains protected by the
startup grace window. When an identity-aware direct wake proves that the exact
stored prior-version container has no active child, UserRunner immediately
compare-and-swap replaces that fence. Concurrent replacement callers converge
on the authoritative current fence record returned by the same compare-and-swap.
A wake-unconfirmed active child is not replaced; the caller retries until the
child finishes, becomes wakeable, or is no longer active.
Foreground requests notify an existing system-mailbox child under its stored exact
fence, including trusted Web direct requests. A verified accepted wake remains
accepted; it does not become a five-second handoff retry or force an abort and
replacement. An eligible runtime already checks actual conversation input and
continues into foreground in the same invocation. Execution-blocked or exiting
children retain their release and immediate-recheck path; a wake hint cannot grant
provider authority. Retention-only invocations still require exact preemption.
Deploy this controller only with runtime images that support this continuation,
or after proving the serving consumer promptly reacts to exact owner release.
Overlapping wakes that receive identity-verified acknowledgement from the same
runtime do not invalidate one another. Wake acknowledgement checks actual
invocation, abort, destroy, and stop changes; the activity generation used to
protect warm-shell expiry is not runtime ownership.
Active wakes use the native container port directly. They do not read SDK
lifecycle state, start a container, or wait for SDK readiness before dispatch.
The wake owner checks the member binding once, records activity, and preserves
the existing timeout, identity proof, bounded metadata drain, and stop/abort
fences. Its existing entry timestamp includes that binding check. Cold starts
continue through the explicit readiness owner; a wake cannot create a new child.
UserRunner calls the unified `ensureProcessing` RPC supported by all production
container classes, including retained-image classes. There is no alternate
legacy wake RPC; a missing method remains an unconfirmed wake. Node HTTP wake
response compatibility is independent and retains its existing identity checks.
A failed transport call to an accepted invocation does not prove the invocation
died. Before clearing the write fence after an invoke transport failure, the
UserRunner probes the RunnerContainer for the exact fence identity
(`attemptId`, `leaseGeneration`, `userId`); a still-active matching attempt
keeps its fence so wakes keep routing to the live invocation. If that accepted
attempt has no durable committed progress yet and the local active-operation
pointer is missing, the fence is preserved for the next identity-aware wake
recheck instead of being cleared from the pointer alone; only the wake path may
then replace the fence after it explicitly reports no active child. Inactive
liveness is explicit no-active-child proof, so the controller clears and
replaces that fence directly instead of asking web status to complete it first.
While RunnerContainer still holds a transport-uncertain exact operation, a
numeric zero child-health count is not inactive proof because that read can
overtake child admission. Liveness retains the exact operation while the shell
is running. An explicit absent wake response, or an exact completed receipt
observed by the lifecycle alarm, initiates the existing exact abort-and-stop path
and becomes inactive only after that path settles; only a verified stopped shell
may clear the local operation without the abort. A running platform container
overrides a stale stopped status.
For the active-wake probe, a verifiably stopped container shell
(`ctx.container.running === false`) is the same explicit no-active-child proof.
Committed-progress recovery stays in the transport-failure adapter, where the
transport outcome is the thing being reconciled. Only explicit inactive proof
may enter accepted committed-progress recovery. A newer workspace version plus
a changed, non-null checkpoint timestamp proves committed prefix progress even
when newer durable mailbox lag remains; recovery clears the exact fence and the
owner-release callback asks Temporal to process actionable remaining lag.
Version-only administrative transitions are not runtime commit proof. In
particular, retention rollout rearm advances the workspace CAS version without
changing checkpoint time, so a runtime that read the pre-rearm workspace cannot
checkpoint over the due wake and an ambiguous transport failure cannot
misclassify the migration as runtime completion. Mismatch may clear a
transport-failure fence because it proves that the active child is not the
fenced attempt. Active, unsupported, error, and timeout probe outcomes preserve
the fence regardless of whether a status read appears to show progress. Exact
successful completion clears the fence only by the matching attempt identity.
This prevents duplicate replacement while a live child may still be running and
leaves replacement ownership in the exact identity-aware wake path.
After a successful hosted runtime invocation settles, the container entrypoint
clears the invocation's wake and abort pointers, decrements its active-job
count, and cleans request transport. Only then does the container process send
the parsed result plus its exact attempt and generation to the existing
internal runner-control host. This release-first order lets a successor use the
process as soon as the durable fence is cleared instead of receiving a busy
response. Outbound interception binds the request to the container's user and
runner, then forwards it to that per-user UserRunner. UserRunner re-reads the
current runtime fence inside its atomic completion method and uses the existing
full-token completion compare-and-swap; a stale, duplicate, wrong-user, or
wrong-generation receipt is a no-op. The compare-and-swap winner alone may emit
the existing owner-release callback. This process-origin receipt survives
replacement of the RunnerContainer Durable Object activation and its in-memory
active-operation record. Both a fetch abort and an independent hard deadline
bound the receipt to one second, and any failure preserves the completed runner
result. The ordinary outer RunnerContainer-to-UserRunner result remains the
normal completion path. Structured receipt outcomes distinguish only
`recorded` from `not_recorded`; UserRunner logs the exact durable reason. The
receipt adds no poller, queue, stored recovery job, or second completion
authority, and does not make checkpoint success, idle expiry, container stop,
or elapsed time completion authority.
After that exact compare-and-swap succeeds, `UserRunner` may also make one
best-effort metadata-only RPC to the token's exact runner-container name. The
RPC carries only attempt, generation, and user identity. It is lifecycle advice,
not completion authority: `RunnerContainer` must match it to the successful
outer result retained in memory before it can run the existing warm-shell
lifecycle decision. That result is the sole owner of the interaction generation,
captured when its invocation enters the container; the notification carries
identity only. The two in-memory halves accept either arrival order. A mismatch,
newer interaction, Durable Object activation reset, RPC failure, active child,
retained warmth, or uncertain status/health leaves the ordinary
`sleepAfter` timer as the cleanup owner. No durable notification, retry loop,
queue, scheduler, or second lifecycle owner is added.
An ordinary synchronous active-fence read only observes the registered operation:
it does not advance the interaction generation or postpone completion cleanup.
Inactive, aborting, and transport/cleanup-uncertain reads retain their existing
lifecycle coordination; actual readiness and wake arrivals still advance it.
When the outer RunnerContainer active-operation pointer is missing, a container
wake response must carry explicit identity-checked wake metadata before an
accepted wake is trusted; identity-blind accepted responses from deploy-skewed
or legacy bridges are treated as unconfirmed and retried rather than as proof of
the fenced child. Explicit identity-blind rejected responses from legacy bridges
(`x-runtime-wake-accepted: 0`) fall back to the container health active-job
count: a valid numeric zero active-job count is explicit no-active-child proof,
while missing wake headers and active, missing, malformed, or unavailable health
remain unconfirmed.
The Durable Object keeps lease, in-flight invocation, alarm, and short-lived
coordination metadata only. It does not persist queue history, per-message
completion, outbox truth, assistant channel enablement state, or checkpoint
recovery truth. When a write-fenced invocation exists, the write fence is commit
authority and active ownership truth for orchestration; useful runtime progress
is still proven only by the later durable checkpoint. Local Durable Object
promises are allowed to coalesce work, but they are not durable work truth. The
alarm path is limited to workspace snapshot orphan cleanup; it is not write-fence
maintenance, semantic wake, or mailbox-work scheduling. Durable mailbox lag is
durable recovery truth; when it is observed while Cloudflare still owns an
active write fence, Cloudflare may coalesce it into the active runner instead of
starting duplicate execution. The hosted runtime owns the foreground
conversation-mailbox import loop, imports late rows through the same mailbox
state/input-store path as the initial import, and then notifies the
assistant-engine active-turn controller. If the foreground wake path does not
consume or commit appended mailbox rows, Temporal/web reconciliation rechecks are
the durable recovery path rather than Cloudflare alarm inference. The workspace
runner owns every mutating mailbox path; the outer wake coordinator may only read
or prefetch mailbox state. An intermediate receipt-and-watermark checkpoint carries
the earliest continuation already owned by imported work or the committed workspace;
a terminal import does not invent one.

The runtime reads `HostedWorkspace`, validates workspace version/user metadata,
then restores the encrypted local workspace before fetching mailbox rows. A new
v2 foreground lease restores from durable workspace snapshot truth; dirty local runtime files
are valid only inside the currently owned write-fenced invocation and must not
carry across leases. The
restored `.runtime/operations/assistant/hosted-mailbox.json` file is the
authoritative source for imported per-lane watermarks; `HostedWorkspace`
redacted status is a diagnostic/status surface, not an import progress input.
Fetching after restore keeps user messages appended during restore visible to
the same invocation instead of hiding them behind a stale pre-restore read. An
established conversation-first foreground path takes one authorized
post-restore snapshot of the conversation and system lanes, consumes the
conversation slice first, and then consumes the system slice through the
existing failure-contained pre-assistant phase. A workspace whose imported
system watermark is still zero refreshes the system lane before assistant
execution because its first conversation import can race the one-time
activation append. A pass whose initial import already fetched the system lane
also refreshes it before assistant execution; `system_mailbox` relies on that
post-import check to keep a newly arrived ask from bypassing its owner ordering.
Otherwise, the shared conversation-first snapshot defines the same-turn
system-fact barrier: system facts accepted before it may affect the current
turn, while facts appended after it remain durable for their normal wake or a
later pass. A failed mixed snapshot falls back
independently by lane, so system-lane denial or import failure cannot suppress
current conversation work. Additional system pages remain ordinary system-only
fetches. System-only fetches omit the optional group sponsorship presentation
read because no conversation item can consume it. Late conversation input
continues through the active-turn import path and retains foreground priority.
Cold bootstrap and background-only mailbox semantics are unchanged.
The runtime stages decoded conversation rows as assistant input and marks the
active invocation dirty. Foreground runtime work may defer intermediate checkpoints.
The active invocation remains dirty until the runtime-owned
idle-floor—or last-chance shutdown—`idle_shutdown` checkpoint succeeds.
RunnerContainer never records pending checkpoint intent. Activity expiry is
cleanup-only and uses two clocks: `HOSTED_EXECUTION_RUNNER_LIFECYCLE_REEVALUATION_MS`
controls how often an idle shell is reconsidered, while
`HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS` is the post-completion conversation warm
lease. The assistant runtime observes only fresh staged conversation input or
recovered conversation input admitted to the provider. The container process
publishes that observation as a private completion watermark in its health
response. At each lifecycle expiry RunnerContainer derives the remaining lease
from that live child watermark, re-arms the platform timeout while the lease or
active work remains, and destroys the shell after expiry. Durable Object
reconstruction reads the same resident process; a replacement process starts
without inherited warmth. Replay, system-lane work, device sync, and generic
maintenance do not mint or slide the lease. An inactive old child missing the
watermark has no current conversation lease and is cleanup-eligible; its active
work count remains independently authoritative. Child health failure and the
wake-versus-destroy race retain and re-arm fail closed.
Plain-text Linq plus
attachment-free Telegram and WhatsApp input skips projection and cannot be
delayed by projection initialization or history scans. Linq links, direct email,
and attachment projection status are logged, and their artifacts remain
rebuildable best-effort state rather than a reason to take another workspace
checkpoint or create a durable retry queue. Successful attachment projection
may make raw paths, image evidence, or audio/video transcript evidence
available to the same assistant turn.
Authenticated group transcript rendering keeps the opaque assistant input
reference and server-derived sender handle authoritative. Telegram may carry a
bounded display name from trusted ingress. After durable Linq import, prompt
preparation may call the Web-owned `read_participant_display_names` boundary
with one bounded unique-handle set. Web matches each handle to exactly one
current joined, unsuspended membership and decrypts only its
membership-implied `profile-name.v0` snapshot; it never traverses selectable
health grants or device state. The synthetic runtime must remain active, but a
connected room with no hosted-group row is treated as an empty profile-
membership set so presentation does not depend on unrelated group setup. An
authorized profile name wins. A canonical phone with no member match, or with
one unsuspended matched member but no profile name, may reuse the existing human
owner address-book advisory reader; an ambiguous or suspended member match
remains unnamed. The advisory reader rechecks owner existence, suspension,
launch consent, projection enablement, safe uniqueness, and its KMS/storage
boundaries. A granted profile share with a null, not-yet-materialized snapshot
is unavailable instead of profileless. The advisory reader admits at most 16
phones; only that exact prefix may produce contact labels or miss evidence, and
overflow handles remain operation-local. A successful response returns labeled entries with only
`senderHandle`, `displayName`, and `displayNameSource` (`profile-name` or
`unverified-owner-contact`). Its optional `nameMissSenderHandles` contains only
exact requested handles for which every applicable authorized profile/contact
source was successfully checked and no safe label exists. Pending snapshots,
bounded-lookup overflow, policy, ambiguity, suspension, authorization, and
rollout omissions are excluded. The response
never returns a hosted member id or participant id.

The assistant-runtime presentation reader owns one operation-local memo and one
bounded versioned file cache at
`.runtime/operations/assistant/state/group-participant-display-names.json` for
those results. Initial prompt preparation reads unresolved unique handles once,
including a 20-message/four-sender burst as one four-handle request. Later live
admissions reuse operation-local positive, negative, and fail-soft entries and
batch only newly unresolved handles. Across ordinary turns and fresh reader or
process instances sharing one local workspace, a validated profile or
owner-shared contact entry has a fixed 14-day TTL and only an explicit
`nameMissSenderHandles` entry has a fixed six-hour TTL. An omitted handle
without that evidence remains operation-local. The
2,048-entry insertion-ordered file uses opaque SHA-256 keys binding the
callback-bound runtime member, exact accepted-input route conversation key,
channel, and normalized handle; hits neither slide expiry nor reorder eviction.
The fixed-path JSON is atomically replaced under `0700`/`0600` permissions and
rejected above two MiB. Missing, corrupt, oversized, or unreadable files are
ordinary misses. Failures, policy-limited reads, and malformed or unauthorized
responses are operation-local only and never written. There are no timers,
resident mirror,
single-flight, mutation invalidation, locks, or distributed cache owners. The
file is classified as portable, rebuildable assistant operational state, so
encrypted hosted workspace snapshots retain it across replacement or cold
restore. A renamed or newly unauthorized label may therefore remain visible
until the existing fixed TTL expires. Neither cache layer becomes profile or
contact state. Profile names render as display-only profile text; owner-contact labels render
explicitly as unverified display-only text. Neither label nor the raw handle
authorizes participant selection or an effect. Only an accepted opaque message
ref plus trusted server derivation can authorize a participant-scoped action.

The Cloudflare group-tool adapter caps only this presentation action at a
one-second soft deadline, bounded further by the configured control timeout.
The runtime therefore stops waiting before the address-book helper's own
two-second deadline; a later Web completion is ignored. Timeout, abort,
ambiguity, invalid or unauthorized state, suspension,
consent loss, KMS/storage failure, parser skew, or any other failure returns no
label, ignores late completion, and does not block or acknowledge conversation
work. Every other group-tool action keeps the configured timeout.

`displayNameSource` is an additive response field. New parsers accept an omitted
field from an older Web deployment as `profile-name`; old parsers reject the new
field, after which the existing fail-soft reader leaves the transcript unnamed
while normal conversation continues. The enclosing participant-evidence
contract requires a Web-first rollout: deploy Web's backward-compatible reader
before the runner and Cloudflare release. During that brief skew, an old runner
may omit a label when Web emits contact provenance, but normal conversation and
participant authorization remain available. Roll back the runner and Cloudflare
before Web. After the fleet converges, verify one profile label, one owner-
contact label, and one participant-scoped action from an opaque accepted-message
ref. No database, workspace, mailbox, or input-event migration is required.
Assistant prompt preparation reads derived attachment evidence sequentially
under one 32 MiB budget for the current turn and a 16 MiB per-file limit. Hosted
artifact materialization rejects an external artifact whose declared size is
over the caller's limit before fetching its bytes. Evidence outside those
bounds remains rebuildable local state and is omitted best-effort; it must not
block an already accepted foreground turn.
Retryable mailbox import blockers, including lane gaps, missing or temporarily
unavailable sidecar payloads, deferred imports, and retryable importer blocks,
stay pending instead of aging into quarantine. They do not advance lane
watermarks, and the runtime result carries the next fast mailbox retry wake so
Cloudflare can promptly reinvoke the workspace.
When no local import state changed, that retry wake is scheduling metadata only:
it must not mark the restored workspace dirty or force an idle-shutdown
checkpoint.
Browser-vault refresh now enters through normal runtime work with the active
write fence rather than a separate container refresh route, and failure or
staleness cannot mutate runner checkpoint, reply, or wake state.
Conversation import is discovery, not assistant handling:
mailbox watermarks prove only that source input was staged. A conversation input remains
pending until the assistant runtime writes durable terminal auto-reply evidence
for that input, such as committed reply intent evidence or explicit suppression
evidence. Auto-reply channel state stores the durable assistant-handling cursor
(`eligibleAfter`) for that channel. The assistant automation scanner advances
that cursor only after terminal handling tells it to advance; mailbox import,
Assistant Input ID creation, and active-turn notification must not advance it.
Inbox projections are rebuildable scan acceleration and must not hide
imported-but-unhandled assistant input. Late same-conversation input is
supported by the hosted foreground mailbox import loop plus the store-backed
assistant input spine: a payloadless runtime wake causes the active child to
import conversation mailbox rows, stage any new `AssistantInputEvent` records,
run prompt-preparation effects best-effort, and notify active-turn admission.
That notification is a best-effort latency hint. If it is early or missed,
foreground refresh may recover only exact input IDs already imported by the
current workspace invocation. Active-turn admission composes the recovered
cursor-ordered prefix with any notified exact IDs and admits every valid
same-room successor up to the existing cumulative cap. All candidates still
pass the existing replyability, same-conversation, route, capacity, and
exact-successor checks without broad pending-index discovery or mutation.
The pre-delivery system-mailbox consistency barrier may pause that loop, but it
must resume before delivery or background drains continue. A
source-less wake preempts those drains only after the resumed import proves new
conversation work; a no-progress or system-only nudge must not starve bounded
maintenance or the idle checkpoint.
The assistant engine admits the frozen same-wake compound batch before provider
start without broad hosted mailbox rediscovery. Initial selection, recovered
pending selection, live admission, and terminal accepted-input revalidation use
the existing conversation lane sequence for adjacency. Intervening system work,
including device-sync wakes, does not split neighboring conversation inputs.
Positive increasing shared causal sequences remain required, and the terminal
accepted input retains its canonical causal sequence for field-level mutations.
System-fact application and effect authority remain with their existing owners;
batching does not wait for, consume, or grant authority to system work. While a Codex turn is live,
later mailbox input may still be imported and staged. Its exact staged input ID
may join through the generic live-steering path while the current provider
request is open, only while the turn remains below the cumulative 50-message
initial-plus-live bound, and only when the stored event is the next positive
conversation-lane successor with increasing positive causal order and preserves
the direct actor and native reply
anchor, or for an authenticated non-direct group preserves the room, delivery
route, account/audience, projection readiness, and reaction boundary. Every
completed provider text or media segment remains deliverable for ordinary
turns. An ordinary interactive Linq/iMessage or Telegram group auto-reply is the
narrow exception: provider request 0 is an in-memory draft until the existing
commit boundary, and late input during a four-second held-draft window may
select one same-thread provider request 1 whose result replaces that draft. A
projection-pending input is a causal barrier until the existing
projection-completion notification retries it; terminal projection failure is
still replyable through the normal fallback. Duplicate staging and
projection-completion notifications at or behind the newest queued or committed
frontier are ignored before exact-successor proof. A successful `turn/steer`
acknowledges transport only; instant steering (see `ARCHITECTURE.md`) changes
when Codex samples the steered input, not this acknowledgement or journal
contract. Before any hosted tool effect or final delivery,
Murph journals and checkpoints only accepted inputs at or below that tool
request's or provider result's authoritative delivery-context ordinal. An
acknowledged later input that remains above the ordinal stays pending for a
normal later assistant turn. Outside the held-draft group exception,
first-response closure removes the conversation registration and starts no
further steer, but retains the existing provider-turn correlation until the one
steer already started under that exact key settles; a rejected steer is not
acknowledged and its input remains pending. In the exception, request 0 pauses
provider steering but keeps conversation admission registered until an atomic
quiet cutoff or one reconsideration admission. A successfully committed live
steer during request 0 also selects reconsideration and keeps registration open
through request 1, which closes at its first completed response. Missing input,
a conversation-lane gap, a boundary change, capacity
overflow, or input arriving after the final cutoff remains pending for a normal
later assistant turn. Strict active-turn-targeted input still fails closed
instead of falling through. Reconsideration is capped at provider request 1 and
only its selected conversational result may enter transcript, terminal
evidence, and outbox state; completed tools and progress effects remain
authoritative and are not repeated. While either held request remains
fallible, source events and the accepted-input journal own recovery; canonical
user transcript entries and their journal references materialize only after
the selected turn crosses `commit-started`. A failed request 1 can therefore
retry the same source events without leaving duplicate transcript history.

When a checkpoint rejection or fatal steer failure cancels the held-draft
wait, the active-turn controller propagates its recorded fatal admission
error unchanged through existing fatal handling and redacted runtime
diagnostics. Without a recorded fatal admission error, the original rejection,
including caller cancellation, is preserved. A late inactive-steer rejection
still leaves the input pending for reconsideration.

Final-delivery and hosted-tool effect keys use the newest accepted causal input
as the stable
replay anchor while the full answered-mailbox set remains attached as evidence.
Mailbox attachment captures become replyable after download, normalization,
local canonical storage, and attachment-evidence staging. Their media and receipt
uploads run in the background and are best effort: upload failure does not roll
back the local file or block provider start. The existing canonical write lock
keeps that publication ordered with later canonical writes, and the invocation
tracks its completion before replacing or releasing the workspace. A later
snapshot can preserve a capture whose immediate backup failed. A crash before
backup and checkpoint may lose that copy.

Inbox capture receipt replay, like audit replay, reconciles a missing append
prefix by immutable record identity. This lets a later successful backup restore
without an earlier failed backup. It rejects malformed records, duplicate IDs,
and conflicting contents; other canonical ledger append guards remain strict.
The runtime reader and writer ship together. A rollback to a reader without inbox
reconciliation may reject a receipt chain with an omitted capture and fall back
to its snapshot; complete a current-reader snapshot before such a rollback.

When ordinary mailbox import produces or reuses a canonical write receipt, the runner
publishes the receipt-log fingerprint and the advanced imported watermark in
the same status checkpoint. That progress checkpoint is still required when
the receipt fingerprint is already durable: receipt durability proves the
canonical write, not the corresponding mailbox watermark. Pending attachment
backups are excluded from the provider-start barrier. A completed attachment
backup publishes its receipt status before releasing canonical write ownership,
so a later writer observes the same receipt chain. A later attachment capture
whose commit times out behind that outstanding backup stays a retryable
mailbox block (`conversation-import.canonical-write-busy`): the item keeps its
watermark position, records no terminal attachment evidence, admits no reply,
and retries through the ordinary mailbox retry path.

Parser claims live only in the two conversation preparations, which join every
claim before closing the runtime. The only active preparation resets running
attempts by exact job and attempt before capture replay or any claim; a concurrent
preparation skips recovery. Published parser evidence stays authoritative, and
late cancellation or completion from an older attempt matches nothing. Drain
active parser ownership before replacing or rolling back the runner image.

Receipt replay is fail-stop for each restore attempt. The encrypted R2 reader
owns artifact failure disposition: transport, object-read, key-resolution
request, and service failures remain retryable, while a persisted object with
a malformed envelope, unavailable key ID, or deterministic decryption failure
is terminal. If a retryable read failure or an operational local failure
reaches receipt recovery, including through a materializer cause, the runtime
discards that local tree and fails the invocation without changing the durable
receipt fingerprint; a later invocation retries the same input. If the artifact
failure is terminal, or if referenced content is missing, malformed, conflicting,
or deterministically fails integrity or tree-shape validation, the runtime
instead reloads the authoritative snapshot before admitting foreground work.
That failed receipt batch is rejected as unauthorized recovery input and its
active fingerprint is removed; the runtime reports the degraded recovery but
does not create a repair owner or claim the rejected batch remains repairable.
A later canonical write starts from the authoritative snapshot with a fresh
receipt log, so repeated deterministic recovery failures cannot acquire
foreground authority or checkpoint partial state.
Accepted-input journaling, transcript updates, checkpoint bookkeeping,
provider-request metadata, and outbox intent creation remain on the normal
local assistant-service path. The same-reply coalescing window closes when the
bounded batch is selected before provider start; mailbox input that arrives
after that boundary remains durable staged input for a later turn.
For accepted Linq input positively identified as iMessage, or Telegram input
with a valid numeric provider message target, the prompt may show the existing
input id as an opaque `Message ref` when at least one targeting action is
eligible. Linq SMS, RCS, and unknown service types expose no ref. Exact-message
replies and reactions use one resolver that binds the ref to the current
accepted delivery context, reloads the stored input, and rechecks route,
audience, group-actor, provider-target, and action-specific authority. Provider
ids never cross into model-visible state. Reply selection annotates a normal
response; each delimiter-generated bubble persists the same true-only
`nativeReplyRequested` marker and target. Reactions remain the existing
`message-reaction` operation, and unmarked automatic replies remain flat.
Hosted Linq reply sends are idempotent when an outbox idempotency key is
present. The Linq HTTP layer may retry those POST sends on transient transport,
408, or 5xx failures, and the hosted outbox must keep such failures retryable
instead of terminal. Non-idempotent POST sends still fail closed unless the
provider confirms a safe retry contract.

This is the deploy/reset recovery contract. If a Cloudflare Durable Object,
worker isolate, or runner container resets after local mailbox staging but
before the runtime-owned idle-floor—or last-chance shutdown—`idle_shutdown`
checkpoint succeeds, the next
invocation reimports from the web-owned mailbox because the staged watermark was
never checkpointed. If reset happens after a successful final checkpoint but
before terminal handling, the next invocation must still run the assistant
phase, because replay authority comes from staged assistant input plus missing
terminal auto-reply evidence, not from mailbox import progress.

Mailbox import has no provider-visible pre-assistant side-effect phase.
Provider-visible cleanup and read acknowledgement must not run between local
mailbox staging and assistant admission. For Linq input with link parts,
attachment-bearing non-email input, and direct raw email, local inbox projection
and audio/video transcript enrichment may run after local staging and before
assistant admission because they update rebuildable local projection artifacts
and `AssistantInputEvent` projection metadata. Plain-text Linq plus
attachment-free Telegram and WhatsApp input proceeds from staging to admission
without that work.
Projection updates must not request an additional workspace checkpoint. Linq
inbound message deletion is still eventual, but it is
queued only after terminal handling evidence is durable under
`.runtime/operations/assistant/auto-reply/evidence/<captureId>.json` and is
drained through hosted provider-cleanup after the next successful runtime-owned
idle-floor workspace checkpoint. The first deferred cleanup wake is
scheduled after the configured idle-checkpoint horizon so cleanup cannot shorten
the warm idle window; actual cleanup failures use the provider-cleanup retry
delay. Delivery and provider-cleanup drains recompute cleanup
wakes from the post-side-effect state, not from a pre-side-effect base wake.

On an established default invocation, container preparation overlaps the ordinary
write-fenced mailbox fetch with workspace restore. The versioned workspace's
explicit conversation and system imported watermarks are speculative hints only;
missing or malformed hints leave fetching with the restored importer. The
lightweight mailbox-prefetch module shares the existing batch limit, lane order,
and cursor matcher without loading the full runtime before restore. No message
content is added to direct ensure, Temporal, or the launch-job contract.

After restore, reuse requires matching local watermarks, lanes and batch limit.
Bootstrap and canonical-receipt recovery fallback discard the candidate. A pending
startup wake permits reuse only when its authenticated, complete two-lane
`mailboxWakeHighWater` is covered by the prefetched response high-water marks.
Temporal supplies this hint only for mailbox-only reconciliation. Newer or unknown
wakes require a fresh fetch; coalescing takes lane maxima and any unknown wake
removes coverage for that entire burst, including wakes buffered before runtime
readiness. Older producers and containers omit the hint and keep the fresh-fetch
behavior. Ship the consumer before the optional producer. Roll back or disable
the producer before restoring a Worker with the old strict ensure parser.
Coverage is intentionally unavailable when reconciliation has due or unknown
control work; measured savings apply only to eligible mailbox-only wakes. Fetch failures retain the importer's ordinary retry, while
cancellation propagates through the existing invocation signal. A match uses the
same request count with overlapping waits; a discarded or failed speculative
request can add one bounded fetch. Existing Web policy, Worker inline decoding,
sidecar reads, consumed replay, system barriers and checkpoint ownership remain
unchanged. Active-runtime followups keep their existing fetch/prefetch behavior.

Live hosted workspace restore accepts a v2 direct-R2 snapshot ref or null
bootstrap state. Pre-v2 full/base, working `{base, delta}`, and layered
`{base, hot}` refs fail before local mutation or artifact reads. Shared legacy
ref decoders remain for stored-object cleanup and historical metadata
compatibility. Live v2 snapshots are one encrypted zstd-compressed
tar object uploaded directly from the container to R2 through a short-lived
presigned `PUT` URL. Direct conditional and managed multipart PUTs retry HTTP
429, 500, 502, 503, and 504 once within the original presigned deadline, using
the existing jitter, identical encrypted bytes and object/session binding.
Cancellation, expiry, repeated failure, and response-followed-by-412 retain
fail-closed behavior; successful uploads still require ordinary completion
verification before checkpoint publication.
The Worker handles only JSON start, presign, complete,
abort, and data-key unwrap metadata, stores a short-lived upload session without
the URL or data key, verifies the object by `HEAD` on completion, and never
receives the snapshot body. The v2 format is a greenfield zstd hard cut, so
gzip v2 refs are intentionally unsupported. The bridge no longer writes foreground
working commits. Mailbox import, active-turn acceptance, assistant-runtime
commits, canonical-runtime commits, provider cleanup, system-mailbox receipts,
and pre-delivery outbox state must not enter workspace snapshot construction;
the foreground caller tripwire fails those paths before the bridge. Bootstrap
or live foreground paths must not fall back to broad foreground full snapshots,
path-scoped working deltas, legacy hot producers, Worker-body snapshot uploads,
or artifact-sidecar v2 producers. `idle_shutdown` is the only new checkpoint
snapshot producer. `canonical_runtime_commit` instead uploads exact canonical
write receipts and publishes a receipt-log head ref through a status-only
workspace checkpoint that retains the prior snapshot ref. Web retains its
workspace-version CAS and equal-or-plus-one generation invariant; rejected
transitions add only a fixed regression, skipped-increment, or invalid-initial
error code to the existing publication-failure event, never generation values
or checkpoint contents. After draining system work, idle snapshots derive their
progress generation from the checkpoint builder's latest accepted workspace,
which also owns the expected workspace version. A foreground projection can
precede canonical publications and must not supply an older generation.
Capacity, log shape, and payload lengths are validated before
upload. The complete immutable payload, receipt, and log artifact set then
uploads in small fixed concurrent waves; every started wave settles before a
failure returns, and the checkpoint publishes the log ref only after the whole
set succeeds. If that checkpoint has an ambiguous transport outcome, the
Cloudflare workspace port retries the identical expected-version CAS once. It
accepts a version-conflict response only when the active invocation fence still
matches and the returned workspace is the exact requested successor, including
the receipt fingerprint, snapshot ref, wake fields, and retention wake.
If the retry cannot prove success, the port reports an unknown canonical write
outcome with the first failure as its cause. The runtime immediately aborts the
invocation and clears its clean checkpoint marker; core preserves applied files,
receipts, and the committed operation record. Queued tools and tool results stop
at that fence. A later invocation cold-restores the snapshot and receipts Web
actually accepted.
Cloudflare forwarding maps an unreadable successful checkpoint response to a
server error so this bounded ambiguity path remains reachable; verified
authority and fence rejections remain deterministic `401` failures. Cold
restore replays that log over the prior snapshot and marks affected context
domains dirty. The initial mailbox import uses the same canonical mailbox-write
port as later runner imports, including bootstrap lane selection and
conversation deferral. When that import performs a canonical write, the runner
publishes its receipt and imported watermark atomically before later assistant
or managed-automation writes can add dependent receipts. Restore can therefore
replay the complete canonical sequence directly over the published snapshot
without reconstructing unauthenticated local prefixes. Receipt logs remain on
the existing v1 schema so every prior reader can restore a newly written log.
Each immutable log is at most 64 KiB and exposes at most 64 active receipt refs.
When the active prefix is full, the current writer parses the refs in canonical
first-occurrence order, flattens their actions into one deterministic v1
receipt, and starts the next active prefix with that compacted receipt and the
new receipt. The log's optional cumulative count and receipt-hash provenance
are ignored by prior readers. After the first compaction, the physical v1
entries array remains padded to 64 with duplicates of the first active ref and
an optional active-prefix count identifies the meaningful leading refs. Prior
restore already deduplicates those refs in prefix order, while a prior writer
sees its existing full-log boundary and cannot erase the new metadata.

The current reader validates the active prefix, duplicate-only barrier padding,
cumulative count, and provenance before replay. It admits at most 512
cumulative receipts, fetches receipt artifacts in fixed waves of eight while
applying them in canonical order, and bounds one compaction's receipt bodies
and flattened output to 4 MiB. That byte ceiling can stop unusually large
receipt histories before the 512-count ceiling; canonical payload object bytes
remain governed by their existing integrity and artifact-store contracts, not
this log bound. Invocation requests admit at most 100 mailbox items. When a
restored log reaches the 63-receipt background admission boundary, the runtime
consolidates it through an idle snapshot before foreground mailbox or assistant
work; the remaining active-prefix capacity lets one already-admitted
background append finish before cooperative yield is observed, while
foreground writes can compact the v1 log until the next quiescent checkpoint.
One workspace-version CAS publishes the recovered files, current wake and
cleared receipt-log status together. Web accepts a snapshot with a valid owner
and version even when conversation rows are pending; `conversationInputAhead`
is an observation in the response, not a rejection
(`apps/web/src/lib/hosted-workspace/store.ts`). Pending rows stay durable, and
a default-mode invocation imports them in the foreground pass that follows.
A failure before acceptance leaves the prior snapshot, receipt log and wake,
so the next invocation repeats idempotent replay and consolidation. After a
lost acknowledgement, the next invocation reads the cleared successor.
Earlier runners wrote a recovery marker and a temporary mailbox wake. Current
runners write neither, but still restore a retained marker's saved wake,
including a saved null wake. The two receipt-log pointer fields and three
recovery-marker fields stay reserved outside the ordinary 96-field
redacted-status budget at transport parsing and workspace persistence
boundaries; ordinary status remains capped at 96 fields.
Later idle snapshots omit the receipt-log status. The pending-log limits bound
log traversal and retained receipt-reference count, not receipt/payload body
bytes or all replay work. They also do not govern object retention: encrypted
owner-scoped receipt, log, and payload artifacts are not eagerly deleted after
consolidation until the artifact store has a reference-safe owner-scoped
retention primitive.
`idle_shutdown` is the snapshot boundary for warm-runner wind-down: it maps to
a direct-R2 v2 snapshot from the effective restored state, runs through the
ordinary invocation lease shortly before container sleep, and checks the lease
during the broad snapshot walk so stale idle shutdown can abort before direct
R2 upload. Before planning begins, the runtime completes the resident-Codex
background boundary described above; no snapshot may race admitted optional
enrichment or an unowned background terminal. Snapshot planning, archive
construction, upload, and publication hold the vault's canonical-write lock as
one transaction. A canonical mutation may therefore complete with its receipt
before snapshotting starts or begin after the published snapshot boundary, but
it cannot change the local canonical base
between archive collection and publication. `packages/assistant-runtime` owns
the hosted invocation bridge,
snapshot planning, diagnostics, and mailbox-import policy; Cloudflare supplies
only explicit platform capabilities such as mailbox payload decode, direct-R2
ports, and the local encrypted archive writer.

Direct-R2 snapshot body reads have a 15-second inactivity budget for each pending
stream read. Consumer hash/decrypt work between reads does not spend that budget;
the original signed-URL expiry still bounds the complete download. A body-idle
timeout cancels that stream and uses the existing two-attempt restore read loop.
Caller cancellation and the overall deadline remain terminal, and neither attempt
replaces the durable root until byte counts, hashes, and authenticated decryption
succeed. Other control-plane response readers retain their existing timeout policy.
Each body attempt emits scalar-only read-wait, maximum read-wait, consumer-elapsed,
byte-count, and completion diagnostics through the existing structured logger.
Read-wait includes event-loop scheduling delay and must not be called pure network
latency. The existing persisted restore timing fields keep their current meaning.

True idle-shutdown maintenance also compacts
`ledger/integration-ingests/YYYY/YYYY-MM.jsonl` shards in place before snapshot
planning. Closed plain/gzip shards and current-month plain shards of at least
4 MiB are eligible for lossless quality-5 Brotli. The core owner validates all
rows and the exact decompressed byte receipt before publishing the archive and
removing the source. Pending
foreground work skips this pass, and a runner wake, shutdown, or 30-second pass
budget aborts it. A timeout or ordinary compaction failure is logged in
aggregate and does not suppress the checkpoint; remaining old representations
are the next pass's worklist. Readers and amendment planning repair encountered
identical duplicate representations under the canonical lock, with complete
independent validation; conflicts fail closed. Startup performs no archive sweep.
No compaction queue, marker, or second persistence owner is introduced.

Snapshot publication externalizes an unambiguous integration-ingest Brotli shard
only when its month is older than the UTC month of now minus 10 days. This keeps
closed months inline for 10 full days, exceeding the routine 7-day lookback.
Existing cold references remain cold; a thawed month waits for the same cutoff
before publishing its amended hash. The current/future-month rollback guard uses
the true current month. Inline closed shards remain readable and included in full
exports. This timing change has no wire/schema change or additional rollback
floor: compatible older runners simply externalize sooner. Existing cold-history
reader/preserver and media compatibility floors still apply; no coordinated Web
or Worker consumer rollout is needed for this delay.

The portable workspace policy excludes explicit unsafe/process-local or
repair-bin material such as secrets, device-sync runtime state, parser
executable-selector config, quarantine payloads, locks, pid/socket files, global
cache/tmp, rebuildable projections, and assistant JSONL event logs. The
private-media-specific exclusion is ordinary inbound hosted video: snapshot planning
reads validated canonical inbox-capture records and excludes every normalized
video path that has not been promoted through an explicit canonical event raw
reference. Pending accepted input may protect the local file for active work,
but never makes it portable; invalid capture metadata fails snapshot planning
closed. Idle maintenance separately gives unprotected video a zero-length
retention window, preserving descriptors and parser derivatives while the
canonical retention transaction appends the tombstone and deletes the bytes.
The one derived-cache exception is the three published query SQLite section files
`.runtime/projections/query-{entities,metrics,wearables}.sqlite`: carrying it avoids a foreground
canonical rescan after a cold restore, while normal source-manifest validation
still discards and rebuilds stale copies. New archives use the POSIX PAX format
so canonical source-file subsecond mtimes survive restore and keep an otherwise
fresh carried manifest fresh; extraction remains format-agnostic for older
archives. No other projection is portable. Assistant
diagnostics snapshots, status snapshots, runtime budgets, pending issue records,
and the diagnostics snapshot's recent warning/error text remain portable; event
logs are bounded local observability only and are rewritten by runtime
maintenance. Codex provider continuity is the exact active rollout JSONL
referenced by live assistant session resume state, not ChatGPT `auth.json` or
the whole `.codex-hosted` tree. Restore downloads and verifies v2 snapshot objects
by `objectKey`, decrypts the encrypted `tar.zst`, and extracts into a fresh durable
root. The bridge accepts only a null or v2 current snapshot baseline and produces
idle-shutdown direct R2 v2 refs. It no longer materializes pre-v2 bundles or
skipped-inline legacy files before archive construction. Canonical write receipt
replay and its artifact reads remain required recovery paths. Ordinary restored
file availability is derived from a regular file within the selected root and
the caller's size budget; it does not require a materialized-artifact cache entry.
Media catalogue missing, expiry, and size decisions take precedence over local
bytes. Per-call materialization results remain transient; the runtime no longer
reads or writes the obsolete materialized-artifact index. Existing index files
remain inert. The skipped-inline manifest reader and writer are also removed;
existing `.runtime/cache/hosted-skipped-inline-files.json` files remain inert
and excluded from archives by the runtime-cache policy. The materializer no
longer reads legacy workspace bundles.

Foreground assistant turns do not publish a separate Codex continuity artifact
or snapshot pointer. Provider-native continuity remains an idle workspace
snapshot concern: if a container dies before the next idle-shutdown direct-R2
v2 snapshot, restore must still be correct from durable mailbox, exact canonical
write receipts, transcript, and assistant runtime state even if provider-native
resume optimization is unavailable.
Fresh-thread starts and stale native-resume fallback may include bounded recent
committed transcript history. That history is semantic assistant content and
must exclude runtime-owned capability URLs that were appended only for user
delivery. Primary native-resume attempts do not replay committed history into
the provider prompt, and the provider-native turn never receives those
runtime-appended URLs. Active-turn input is not serialized as provider prompt
history; it is either folded in before the first provider request, steered
through the live Codex turn, or left unaccepted for a later normal turn when it
misses the live steering window.

Browser-vault replicas are derived dashboard sidecars, not canonical workspace
state. `apps/web` assesses browser-session backstops from the latest replica
ref, the shared current projection generation, client-known ref identity, and a
bounded max-age policy; ref presence alone is never freshness. Every newly built
replica and published ref carries the shared generation marker. A missing or
mismatched marker remains readable for deploy compatibility but is always stale,
so opening any browser-vault-backed surface requests the existing refresh path.
Projection-shape or projection-interpretation changes that make older sidecars
incomplete must bump that one shared generation; feature routes must not add
their own replica-version checks. Workspace checkpoint timestamps are not
content-version signals for replica freshness. Stale session reads may still
serve a usable replica, but they must mark it stale and request refresh after the
HTTP response.
An explicit authenticated browser refresh may also mark a metadata-current
replica pending after a product-owned write handoff. The current readable
replica stays visible while the shared browser-vault client uses its existing
fast-then-slow pending polling. An in-memory marker keeps that explicit cycle
pending until the requested ref changes or the provider ends; ordinary current
non-pending replicas do not poll, and the assistant runtime remains the sole
owner of replica hashing and publication.
Web represents that request as ordinary low-priority runtime work only when its
freshness policy explicitly asks for it; normal nudges do not become browser-vault
refresh sweeps just because a workspace has no replica yet. Foreground work may
schedule refresh as ordinary runtime work, but workspace snapshot checkpoints
write only the workspace snapshot ref; they do not publish browser-vault
replicas.
The browser refresh control identity is stable for one workspace version.
Repeated browser polls reuse the durable mailbox row and do not signal Temporal
again. A later workspace checkpoint creates the next refresh identity. The
existing scheduled mailbox handoff sweep re-signals an unconsumed browser
refresh row when its first Temporal signal failed. If a workspace checkpoint
creates another browser-only wake before the requested refresh finishes, the
runtime finishes or terminally defers that refresh before it imports the later
request. Conversation and other foreground work still preempt refresh work.
Browser-vault replica writes require the active runtime write fence and publish
the latest replica ref separately, without changing the workspace checkpoint
version. Web and Worker/runner deploy skew stays fail-soft: Web may serve a
legacy readable replica while refresh remains pending or stale, but the Worker and warm containers
should converge immediately after a generation bump so refreshes produce the
current marker instead of repeatedly publishing legacy refs. During rollback,
an older Web or Worker parser may omit the additive marker while echoing an
otherwise identical ref. The browser loader may restore only that omission from
its exact known ref or the authenticated replica payload; present mismatches and
all other immutable-field mismatches still fail closed.

The assistant runtime owns the refresh build. It computes a stable canonical
query-source hash from sorted source-relative paths, byte sizes, and content
hashes; mtimes, generatedAt, user ids, and runtime cache paths are excluded.
Each freshness hash still covers all canonical source bytes, but parses only
experiments through query's cancellation-aware `readBrowserVaultReplicaExperiments`
export to find referenced outcomes. That narrow read retains strict parsing,
canonical paths, default visibility, and entity ordering without building a full
vault read model. Referenced outcome bytes (including duplicate references and
malformed or mismatched files) and validated Pattern vocabulary retain their
existing hash identity and accounting; missing outcomes are omitted and
unreferenced outcome files are not scanned. Full-snapshot strict parsing remains
in replica construction, not the three freshness hashes.
Ordinary background system work uses that existing source hash, generation, and
max-age policy to skip a current replica. Only an exact Browser Vault refresh
request forces reconstruction of a metadata-current replica, including its
existing delayed retry. Workspace-version churn alone does not force a rebuild.
Refresh reads one strict canonical source snapshot from the restored `vaultRoot`,
derives its metric projection in memory, and does not read, rebuild, or mutate
the local SQLite query projection. It recomputes the source hash before publish
and discards the attempt if source content changed. Empty current query-visible
content is publishable so deletions can clear stale dashboard state. Runtime-side
refresh runs only after foreground work and checkpoint correctness are settled,
is capped by the browser-vault replica byte limit, and races the existing runtime
wake signal; if a wake arrives before publish, refresh retains the current work
instead of publishing partial state.
The default owner's refresh qualifies notifications through the existing bounded
conversation/system mailbox prefix read. Only a fully caught-up empty prefix,
unchanged owner and processing mode, clean local runtime, and no ready image
completion allow the current refresh to continue. Real work, incomplete coverage, or a failed
read retains conservative preemption. The qualification read shares the refresh
owner's cancellation and is aborted and joined before release; a notification
accepted during that boundary remains available to foreground handling. An empty
scheduler hint therefore cannot abandon a dirty replica refresh after its
recording item has already completed.
The default refresh deadline is 60 seconds and remains bounded by any earlier
invocation deadline. Cancellation reaches the direct canonical reads, replica
build checkpoints, content hashing, and size serialization; parallel source
reads share that signal and every started child settles before the lane returns,
so timed-out or preempted work cannot continue beside a successor attempt. A
Browser Vault control or no-record device-sync item that already reached
`recording` is selected read-only. A runtime wake or host abort leaves its durable
state untouched for the next foreground-safe opportunity. The exact Browser Vault
control frontier is model-free: the default owner leaves it durable after higher-
priority foreground work, and a `system_mailbox` invocation claims the recording
item for refresh disposition. Its first timeout retains that same item, writes
the existing 60-second `nextAttemptAt`, and checkpoints one future assistant
wake. An invocation before `nextAttemptAt` neither refreshes nor rewrites that
committed item or wake. The non-null `nextAttemptAt` is also the exact retained
item owner's one-retry marker: if that delayed attempt times out again, it creates
no further retry wake and follows the existing terminal no-record path, which
removes the exact item, advances handled-through, and exposes the next model-free
item. The default post-checkpoint and no-progress paths project a delayed wake
only for refresh intent that has no durable Browser Vault item. There is no
inline timeout retry and at most one delayed retry. Conversation work, other
foreground wakes, host abort, shutdown, mailbox budget, checkpoint fences,
source-change detection, publication-conflict handling, and terminal outcomes
retain their existing priority and ownership. A successful delayed publication
or any other existing terminal refresh outcome records and removes the item
normally. Other system-mailbox items keep their existing timeout recording
behavior. Source change, publication conflict, generic failure, and an oversized
replica remain terminal without a future retry; a later browser freshness request
may enqueue new work after the underlying state changes.

A `deferred_timeout` result and the existing `browser_vault.refresh` done event
carry one fixed diagnostic schema. `details.browserVaultRefreshAttempt` is the
closed `initial` or `retry` value supplied by the exact retained-item owner.
`details.browserVaultRefreshStage` keeps the closed broad-stage vocabulary
`initial_source_hash`, `replica_construction`, `replica_serialization`,
`second_source_hash`, `replica_write`, or `ref_publication`.
`details.browserVaultRefreshStep` uses the closed values
`initial_source_hash`, `replica_construction_initialization`,
`replica_construction_source_read`,
`replica_construction_experiment_outcome_read`,
`replica_construction_projection`, `replica_serialization`,
`second_source_hash`, `replica_write`, or `ref_publication`; this separates the
canonical source read, experiment-outcome read, and in-memory projection inside
the broad construction stage. The same event reports bounded, finite,
non-negative integer milliseconds as
`details.browserVaultRefreshConfiguredTimeoutMs`,
`details.browserVaultRefreshElapsedMs`, and
`details.browserVaultRefreshCurrentStepElapsedMs`. Current-step elapsed time is
capped at total refresh elapsed time. The configured value remains the requested
refresh timeout even when an earlier invocation deadline ends the attempt sooner.
Once the initial source hash finishes, the deferred result and
log retain the existing numeric source file-count and byte-total summary; before
then both remain zero.

When a source operation spans the effective deadline, the timeout result also
carries optional `sourceReadAtDeadline: { step, elapsedMs }`. The same done event
adds `details.browserVaultRefreshSourceReadStep` and
`details.browserVaultRefreshSourceReadStepElapsedMs`. The closed source labels
are `canonical_source_read` (`readVaultSourceStrict`), `read_model_construction`
(`createVaultReadModel`), `metric_projection`
(`buildMetricProjection`), and `default_entity_projection`. Source elapsed time
is a bounded, finite, non-negative integer measured through the first operation
boundary at or after the deadline, or through timeout observation while active.
The effective deadline includes an earlier caller deadline, not just the
configured timeout. A synchronous overrun is retained even if later operations
finish before the timer runs; this attribution need not equal the broad step
current when the timer fires. Gaps and cancellation yields have no active source
operation and are not attributed to a later operation. Missing observation or
a deadline outside source operations omits both fields, not a guessed label.

`readBrowserVaultReplicaSource` exposes synchronous, best-effort `onSourceStep`
boundaries through `@murphai/query/browser-replica-server`; null marks completion.
Throwing observers do not change results or cancellation. Timing remains owned
by the existing refresh cancellation owner using `Date.now()` and the single
phase log. No await, I/O, timer, deadline enforcement, retry, publication,
selection policy, persisted state, or monitoring owner is added or changed.
The event never includes paths, filenames, source hashes, content, messages,
prompts, transcripts, health values, member or workspace identifiers,
credentials, provider payloads, raw errors, or distinctive private scenarios.

A later bounded post-deploy natural-traffic query filters
`details.browserVaultRefreshStatus = deferred_timeout`, aggregates counts and
timing distributions by `details.browserVaultRefreshStage`,
`details.browserVaultRefreshStep`, and `details.browserVaultRefreshAttempt`, and
then correlates only privacy-safe durable terminal/removal/publication facts.
Do not issue synthetic production refresh requests for this diagnosis. The
additive fixed-schema fields ship through the normal protected Cloudflare
runner-bundle deployment, have no Web deployment ordering or persisted
compatibility floor, and roll back with the prior runner bundle.

Fresh work and recording items that own post-checkpoint effects retain their
existing pre-effect preparation checkpoint. Missing optional publication
support and missing workspace context remain explicit terminal no-op
classifications rather than implicit fallthrough.

Assistant liveness is the stronger invariant than dashboard sidecar freshness.
The web checkpoint callback must accept a valid workspace snapshot checkpoint
from an older or partially deployed runner when `browserVaultReplicaRef` is
absent or explicitly null. Missing browser-vault replica continuity is
recoverable dashboard state and must not stop mailbox import, assistant
admission, outbox checkpointing, or the runner's ability to reach idle. Browser
session reads return not-modified only when the client already knows the latest
`browserVaultReplicaRef`. Stale or malformed replica metadata may be rejected
because that indicates an internally inconsistent sidecar, not a recoverable
omission. Future
checkpoint fields that are not required to answer user messages must follow the
same compatibility rule: old deployed runners may omit them without blocking
assistant progress, and any stricter lockstep contract needs an explicit
capability/version rollout plan before it can be required in production.
The web checkpoint transaction evaluates workspace-version compare-and-swap
before conversation lag. If the version still matches, it commits the valid
snapshot even when a conversation row exists above the checkpoint's imported
sequence. The matching workspace-version CAS makes the request snapshot,
redacted watermarks, and wake projection one authoritative prefix; conversation
append does not mutate workspace wake state. Web therefore returns optional
`conversationInputAhead: true` without splicing an older wake pair into that
prefix. The flag is a transient observation, not a
persisted work fact or another checkpoint conflict.

A live default-mode runtime that receives `conversationInputAhead: true`
immediately runs the existing conversation import/active-turn path after
checkpoint publication. A retention-only runtime keeps its bounded lane
separation. If shutdown has started, the runtime does not consume a local wake
merely to manufacture a replacement wake, does not create a metadata-only
follow-up snapshot, and does not discard the uploaded snapshot. In both cases
the durable mailbox row remains visible to web/Temporal reconciliation, and the
post-fence owner-release callback asks the existing workflow to re-read runnable
facts promptly; deferred mailbox continuations retain their future wake. If the
runtime imported conversation input before observing shutdown and therefore
staged assistant input plus an advanced mailbox watermark, it records a due
`assistant` wake in the already-required dirty checkpoint. That wake makes the
restored staged input runnable; it is not a metadata-only handoff checkpoint.

The direct-R2 snapshot-complete bridge and runtime parser retain support for an
old web deployment's `checkpointed: false` plus
`checkpointConflictReason: "foreground_pending"` response during rollout. That
response remains a successful transport-level compatibility result and must not
be collapsed into a generic HTTP conflict. Current web no longer produces it;
post-upload local wake checks must not discard a valid snapshot on its behalf.

After a default-mode checkpoint, foreground checks, vault-share delivery, and
required durable-effect follow-up checkpoints precede the Browser Vault offer.
An idle foreground pass retains its current owner while pending or ready durable
checkpoint effects remain. A due mailbox wake alone cannot request an owner
handoff that would skip projection and recording for that owned completion.
Fresh foreground input and shutdown keep their existing interruption behavior;
ordinary owner handoff resumes once the completion effects have drained.
During the Browser Vault offer, a bounded mailbox read qualifies runtime hints
before cancellation. A fully caught-up empty prefix keeps the same refresh and
deadline only while the requested mode is unchanged and no dirty state, image
work, handoff, or shutdown requires attention. Those local conditions are checked
again after the read. Real work, an incomplete prefix, or a failed read preserves
the existing interruption path; harmless hints cannot abandon a saved report's
publication after its recording item has completed.
The runtime offers that committed projection before ordinary due-assistant work or
deferred device maintenance can dirty state again. Browser-only wake retry and
acknowledgement stay within that offer. A runtime-wake interruption or timeout
returns through the existing invocation continuation owner, preserving immediate
foreground admission or the bounded requested-refresh retry and earlier pending
assistant wakes. Ordinary due work without a fresh runtime wake can wait for
the existing 60-second Browser refresh budget and a successor invocation;
fresh conversations and the exact due-assistant durability barrier retain
priority ahead of that offer.

The runtime quiet window derives from `HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS`,
with a shared ten-minute default. There is no independent checkpoint setting.
Newly accepted foreground-priority work restarts the window; ordinary maintenance
and no-progress probes do not. Worker-only progress wakes recheck the dirty
window and allow an idle snapshot to finish. A coalesced wake carrying new
input still interrupts the snapshot. A consented-member Ask observed as deferred by
its admission gate advances the existing checkpoint deadline after foreground
work, preserving checkpoint-before-service ordering without spending its entire
ten-minute validity on idle batching. A checkpoint-gated assistant notification
observed in the bounded system prefetch also advances that deadline rather than
waiting out the idle window. It still waits for successful checkpoint publication
before import; snapshot failure cannot admit it. Ask authority and expiry remain
unchanged.
A no-progress phase that requests only a runtime-projection checkpoint
preserves any active quiet window. If the preceding checkpoint has completed,
that metadata correction does not start a second quiet window; it still
publishes the corrected typed wake through the ordinary checkpoint owner. The
exact assistant wake projected directly by the current foreground assistant
phase may run once per dirty checkpoint generation before that boundary against
the warm projected state, without entering maintenance or publishing a snapshot. A
no-progress hot attempt preserves its exact wake without replaying it again in
the same invocation; a dirty progressed attempt restarts the full idle window.
Mailbox budget exhaustion, pending durable checkpoint effects, staged durable
follow-ups, and inherited, committed, or otherwise unproven wake keys remain
checkpoint-first and do not shorten the routine floor. Shutdown does not use the
hot-service exception; it may take the separate last-chance durability
checkpoint. A restored or committed due wake may run ordinarily when the
workspace is clean, but a dirty invocation checkpoints first. A durable
checkpoint-effect follow-up still carries its real typed wake. Conversation
input actually imported and staged before a shutdown yield carries a due
assistant wake on its real dirty-state checkpoint; a bare runtime wake or
no-work mailbox notification observed during shutdown does not become a
metadata-only assistant handoff.
Routine snapshot planning, archive construction, and direct object upload remain
interruptible until canonical checkpoint publication begins. A foreground wake
aborts that pre-publication work, unwinds the snapshot session and temporary
archive, and returns to foreground import. Once canonical publication begins,
the checkpoint completes and the consumed wake is retained for immediate
post-commit foreground handling.
If an interrupting runtime notification's immediate mailbox probe finds neither
runnable conversation work nor system mailbox work that explains the
notification, that single empty probe is not checkpoint authority. The runtime
retains the notification and restarts the existing idle checkpoint quiet window
so a later causal mailbox wake can enter foreground admission first. Pending or
ready durable checkpoint effects, and their staged follow-up checkpoint, retain
their existing deadline after an empty probe; repeated scheduler hints cannot
postpone their completion by another quiet window. Actual foreground work still
restarts the full quiet window and runs before those effects. It records
only the probe outcome, counts, lane watermarks, and checkpoint-deferral
decision; message contents and item identifiers remain out of runtime
diagnostics.
Retryable mailbox import blocks are mailbox-continuation checkpoints even when
an earlier assistant or device wake wins the projected `nextWakeReason`; web
uses the redacted `hostedMailboxRetryableBlockedCount` as the explicit signal.
The same runner-side liveness rule applies to auxiliary lanes: browser-vault
publishing, inbox projection and audio/video transcript enrichment, provider cleanup and read
acknowledgement, usage record, telemetry, log export, inbox media retention,
post-checkpoint system-mailbox acknowledgement, billing/customer decoration,
and device-connect context enrichment may record degraded status or request a
later wake. They must not prevent mailbox
import, assistant admission, outbox intent checkpointing, or reply delivery when
the user-message trust boundary is otherwise valid. Hard failures remain
appropriate for wrong-user authority, invalid auth, undecryptable mailbox
payloads, mismatched supplied sidecar refs, and lease/CAS conflicts.

Hosted snapshots preserve only active `.codex-hosted/sessions/YYYY/MM/DD/rollout-*.jsonl`
files referenced by live assistant resume state. They do not write a Codex continuity manifest, and they
do not preserve Codex logs, SQLite metadata, prompt history, cache/temp,
auth, credential, key, cert material, unreferenced sessions, or archived
sessions. Restore sanitizes assistant session native
resume state by clearing Codex resume metadata when the referenced rollout file
is absent, does not match the saved Codex thread id, or is not a regular file
under `.codex-hosted`; it then prunes restored `.codex-hosted` contents back to
the surviving session-referenced rollout files.
Checkpoint diagnostics for Codex continuity may expose only thread counts, byte
totals, missing/invalid counters, and keyed hashed rollout-relative names when
the hosted log fingerprint secret is configured; raw Codex home paths,
filenames, prompts, and credentials must not appear in hosted runtime logs.
Without the fingerprint secret, checkpoint diagnostics omit relative-name hashes.

## Ownership Rules

### Web/Postgres Owns

- `HostedMailboxItem`
- `HostedMailboxPayload`
- `HostedMailboxLaneCounter`
- `HostedWorkspace`
- the dedicated hosted runtime-log Postgres store
- `hosted_user_crypto_envelope` signed wrapped domain-root envelopes
- `hosted_user_crypto_audit` append-only hosted crypto authority audit events
- runtime status projection from `HostedWorkspace.redactedStatusJson`, mailbox lag, and bounded logs
- hosted member identity/routing/billing/email authorization
- hosted device-sync authority
- hosted AI usage ledger, pricing/accounting projection, and monthly allowance aggregate
- anonymized assistant-runtime issue sink, including nullable public release,
  stable runtime-name, and occurrence-attempt columns used to correlate failures
  with deploy and runner evidence without adding member identity
- Assistant Ask target resolution, membership-generation and origin binding,
  deterministic request/completion identity, expiry checks, and private return
  route authority; immutable consented-disclosure permissions, per-membership
  grant generations, exact-reaction consent, group return authority, and
  completion revalidation; encrypted mailbox rows remain the only durable ask
  operation state

The runtime may attach one bounded usage-notice delivery target to an assistant
usage record only when every accepted input for that provider request resolves
to the same authority-bound Linq group route. Web remains the notice-claim and
delivery owner. Missing or ambiguous target provenance is explicit and a
thread-container crossing must never derive a replacement from member home
routing.

### Runtime Owns

- mailbox import watermarks
- staged assistant input events and accepted-input journal state
- auto-reply channel state, including channel enablement, `eligibleAfter`, and terminal handling evidence
- assistant sessions, transcripts, receipts, diagnostics, and outbox intents
- pending assistant-runtime issue records stamped at occurrence with the current
  authenticated invocation attempt; a later invocation that retries export does
  not become the issue's attempt
- same-conversation turn revision
- provider delivery and receipt/reconciliation policy
- runtime timers, assistant next wake projection, and the shared inbound
  message/media retention wake projection
- checkpoint timing
- the invocation-local one-child Assistant Ask controller, sealed target
  context builder, consented personal candidate pass, fresh outgoing reviewer,
  and exact-child abort/await lifecycle; none is durable queue state
- checkpoint snapshot policy and metrics (`direct-r2-presigned-put`, the
  512 MiB encrypted single-object and 1 GiB total plain-byte limits, encrypted byte
  size, and warning threshold)

### Cloudflare Owns

Fresh member allocations use the regular runner fleet. The retired experiment
namespace remains drain-only for stored targets; normal releases preserve its
native application and ship no deletion migration. Physical deletion requires
checkpointed retirement of every stored target; the deployment contract is owned by
[`apps/cloudflare/DEPLOY.md`](../../apps/cloudflare/DEPLOY.md#retiring-the-selected-account-size-experiment).

- per-user Durable Object routing
- lease/fencing generation
- the stable `cloudflare-hosted-runner` runtime identity and runner-bundle
  manifest public release SHA injected into hosted assistant issue capture; a
  Cloudflare version UUID and private deployment-workflow SHA are not substitutes
- alarm/fence coordination
- container invocation
- no signed usage-allow decision or live Web usage-gate callback in runner-start
  authority; Temporal consumes the web-owned member-access decision, and
  Cloudflare/runner #587 or newer is the permanent rollback floor while Web
  omits the retired callback route
- exact-attempt revocation of the active fence's managed-AI admission bit from
  the existing signed post-settlement usage response; this does not grant
  allowance, change write authority, or create durable spend truth
- direct-R2 snapshot upload-session plumbing plus legacy encrypted
  bundle/artifact/env/journal object plumbing
- ML-DSA-65 worker-to-web callback signing
- ML-DSA-65 verification of signed ingress/runtime root envelopes and Cloudflare automation
  recipient unwrap by key ID using ML-KEM-768. Web holds GCP
  KMS decrypt authority
- signed Assistant Ask Web-control transport and normal runner-container process
  hosting; Cloudflare does not own ask routing, membership, queueing, or results

Cloudflare does not own product facts, mailbox state, mailbox import progress,
hosted AI usage spend, assistant channel enablement state, outbox truth, or
durable queue history.

### Temporal Hosted Orchestration Owns

- per-user hosted runtime workflow state
- pointer-only mailbox and recheck signals
- reading web-owned reconciliation facts and deciding when Cloudflare should
  process
- short-lived Cloudflare `ensure-processing` activity calls
- signal-interruptible waits, retries, and scalar workflow status diagnostics

Temporal does not own raw webhook payloads, provider verification headers,
provider secrets, mailbox payload content, product facts, workspace checkpoint
truth, or runner coordination. Treat workflow state as durable execution state,
not as queryable product truth.

### Vercel Workflow Owns

- Stripe event-id reconciliation workflow run state after local Stripe signature verification and receipt recording
- workflow event logs for Stripe event ids, retry status, and step errors

Vercel Workflow does not own raw webhook payloads, provider verification
headers, Stripe request bodies, provider secrets, canonical product facts,
mailbox payload content, mailbox state after Postgres commit, workspace
checkpoint progress, runtime processing handoff, message-processing completion,
outbox truth, or per-user runner coordination.

## Runtime Timers

Private runtime timers live in local runtime state and surface only as redacted
due-time projection on the workspace/status surface. Assistant work uses
`nextWakeAt` and `nextWakeReason`; inbound message and media retention share the
independent `inboxMediaRetentionWakeAt` field. Web does not materialize timer
rows, and Cloudflare does not persist timer work items.

Idle retention immediately continues actionable bounded batches, but an envelope
migration blocked before apply is not actionable continuation. Unmigrated legacy
captures and migration blockers recheck after 24 hours, matching protected media.
Cleanup exceptions retry after one hour so an unchanged failure does not keep the
runner inside its idle window. Foreground/shutdown interruption retains its short
five-minute retry. Earlier expiry deadlines already discovered by completed passes
remain scheduled, and ordinary idle maintenance may retry sooner. These schedules
do not bypass migration equivalence checks or claim that blocked content expired.
Retention-only invocations report `runtime.retention_issue` through the existing
best-effort runtime-log owner: closed stage/outcome values, safe error codes, and
legacy/migration blocker counts only. Log failures do not affect checkpoints.
The additive event is safe with an older consumer, which may drop its diagnostics;
release the Web log consumer first when complete diagnostic coverage is required.

If the runner needs a synthetic in-process object for logging or execution
plumbing, it may use an internal-only `runtime.timer` wake. That object is not a
persisted mailbox row unless an external product/control-plane mutation
explicitly appends one.

## Observability

The dedicated hosted runtime-log store is redacted observability, not correctness state. Logs may be
lossy and must not contain plaintext messages, transcripts, vault data,
provider payloads, secrets, local paths, or direct personal identifiers. The
hosted onboarding-follow-up path emits distinct metadata-only records when the
finite three-day automation is seeded, when an exact recognized seed is
reconciled, and when each occurrence completes. Recognized migration sources
are the exact PR 1203 one-shot, the older exact recurring fingerprint, and the
bounded original legacy fingerprint; editable metadata grants no authority.
The same exact recognition predicate guards managed reconciliation, cron scan
and execution, and queued provider entry. Non-current recognized definitions
are effect-ineligible until the existing reconciler has durably produced the
current finite definition; best-effort reconciliation failure therefore cannot
leave an older due occurrence or queued intent able to reach a provider. The
blocked due occurrence uses normal retry/backoff without being consumed. A
terminally stale queued predecessor payload is cleared, while its canonical
source and pending occurrence remain available to the managed reconciler.
Because hosted idle work applies managed automations before draining outbox,
the predecessor-to-current rewrite defers while canonical runtime still owns a
pending delivery intent. Outbox therefore settles against the revision that
authorized the obsolete payload, and a later managed pass converts the retained
occurrence. Authority-stale predecessor settlement is an intentional
cancellation, so it does not stage the generic terminal-delivery failure input.
After that settlement, the existing post-delivery owner re-reads canonical cron
status and includes its retry in the workspace wake projection; if the status
read is temporarily unavailable, it arms the existing short cron-status retry
instead of letting the retained occurrence sleep indefinitely.
Those records distinguish a
persisted onboarding state from the missing-state default and carry only state
status and timestamps, the last authority gate checked, finite-window and
schedule shape, model decision, delivery outcome, and run outcome. A later
provider, tool, delivery, or commit
gate read replaces the initial state snapshot, including the stable unavailable
authority failure reason. They do not carry conversation or vault content and
do not grant execution or state-mutation authority.

The signup-selected daily-local minute remains the schedule source of truth
during maintenance. An exact one-shot migration derives that minute from its
stored occurrence and durably binds the occurrence before changing the source
to daily-local. Hosted queue-only intents retain the exact automation revision;
the existing outbox authority resolver also reads canonical onboarding state
at external provider entry, making completed state terminally stale and
unreadable state retryable without adding another delivery owner.

Successful v2 snapshot lifecycle retention has one owner:
`checkpoint.snapshot_finished`. It carries the bounded request shape, legacy
materialization plan counts, timing, file-count, and byte metrics known at
completion, including `handledConversationMailboxItemCount` and
`handledConversationFrontierSelected`, but never item identifiers. The count is
batch-volume context only. The frontier boolean reports whether the selected
batch contains the exact conversation row immediately after Web's last
contiguous consumed floor. The finished event also records
`webCheckpointAccepted`. When that value and the frontier boolean are both true,
the accepted Web checkpoint carried the exact blocking row; when an accepted
finished event has a false frontier boolean, the gap remains in runtime
selection, mapping, or batch rotation. The fields never imply that exact-row
stamping or the contiguous floor advanced; durable consumption remains that
proof.

Finished snapshot timing is sequential: `snapshotLeaseReadBeforeSnapshotElapsedMs`,
`snapshotSessionStartElapsedMs`, `snapshotRuntimeSymlinkPruneElapsedMs`,
`snapshotTerminalWriteOperationPruneElapsedMs`, `snapshotGeneratedDeliveryPruneElapsedMs`,
`snapshotPendingInputCompactionElapsedMs`, `snapshotAssistantRuntimeResiduePruneElapsedMs`,
`snapshotMediaReferencesPublishElapsedMs`, `snapshotArchivePlanElapsedMs`,
`snapshotArchiveBuildElapsedMs`, `snapshotLeaseReadBeforeUploadElapsedMs`,
`snapshotDirectR2UploadElapsedMs`, `snapshotLeaseReadBeforeCheckpointElapsedMs`,
`snapshotSessionCompleteElapsedMs`, and `snapshotTemporaryCleanupElapsedMs` account
for the checkpoint window. Residue timing includes its provider-cleanup recovery
read. Archive-plan timing includes tree walking, validation and size diagnostics;
archive-build timing now covers only tar, compression and encryption. Historical
archive-build timings included planning. Sum these sequential fields against
`snapshotElapsedMs`, allowing a small remainder for synchronous bookkeeping and
existing diagnostic calls. Presign and PUT timings are nested within direct-upload
timing and must not be added again. A throwing step records elapsed time before
the existing failure or best-effort cleanup handler runs; no new event is emitted.

Idle snapshot completion publishes `hostedOutboxQuiescentSnapshotId` in checkpoint
redacted status, using the existing generated-delivery cleanup's complete outbox
inventory. Only a trusted inventory with no active or confirmation-pending intent
publishes the current snapshot ID; all other results, including cleanup failure,
publish null. Incoming status cannot preserve an older witness. The witness is
private control metadata, not a delivery receipt or public log field. Operator
group-line moves may use it only against the current validated member-bound
snapshot while holding an idle runtime owner lock; the architecture's delivery
settlement rules retain all other route and pending-work checks. Old writers and
either-side rollback fail closed without another scan or foreground operation.

Every finished event reports `assistantRuntimeResiduePruneAttemptedCount` and
`assistantRuntimeResiduePruneCompletedCount` as zero or one, plus the existing
per-category residue removal counts even when zero. A skipped prune has zero
elapsed time; attempted but incomplete pruning means removal counts are unknown,
and the zero defaults must not be interpreted as proof that nothing was removed.
`prunedAssistantRuntimeResidueFileCount` sums known returned runtime-residue and
generated-delivery removals. These diagnostics remain numeric and carry no paths
or identifiers. Existing readers accept the additive fields; old producers omit
them. No coordinated rollout or state migration is needed, and reverting the
producer only removes the added measurements. Compare archive-build timings
across versions only after accounting for the new archive-plan split.

The retained fleet path selects no `checkpoint.snapshot_plan` or
`checkpoint.snapshot_started` event. After v2 snapshot construction acquires
its canonical lock, each attempt selects at most one best-effort terminal
event: `checkpoint.snapshot_finished` after completion,
`checkpoint.snapshot_failed` for a failure, or
`checkpoint.snapshot_preempted` only when the caught failure is the exact
runtime-wake interruption. Each non-success event carries the last reached
fixed `snapshotStage`: `plan`, `session`, `archive`, `upload`, or `checkpoint`.
These events prove local progress only; they do not claim that Web accepted a
checkpoint.

An upload failure may also carry `snapshotUploadFailurePhase`, limited to
`upload_prepare` (local file verification and hashing), `upload_presign`
(write-fence headers and presign request/response validation), `upload_transfer`
(direct PUT and its existing bounded retries), or `upload_receipt` (managed-part
receipt processing). The terminal owner reads the existing safe error phase and
omits unrecognized values. An underlying phase is preserved instead of replaced,
and exact caller interruptions remain unchanged. Session-start and completion
phase/timeout diagnostics and successful upload timings retain their contracts.

Runtime logs remain lossy observability. Finished and preempted info events use
the bounded process-global best-effort queue; failure warning/error events
bypass that verbose queue but still swallow log-endpoint failure, and a runtime
interruption never waits for their completion. Failure before canonical-lock
acquisition, process termination, queue overflow, an unavailable log port, or a
failed log write can therefore leave no terminal row. Row absence is never
checkpoint or failure evidence.
Dashboard and fleet-query migration must therefore use
`checkpoint.snapshot_finished` as the success owner across both historical and
new data, use the failed/preempted terminal codes for non-success outcomes, and
ignore plan/start rows rather than unioning lifecycle codes. Because the
finished owner already existed, successful-volume queries need no backfill;
there is no historical lifecycle backfill.

Web runs one Vercel-authenticated reply-latency monitor every five minutes over
the existing `HostedIngressLatencyTrace`, accepted `HostedLinqDelivery`, and
conversation `consumed_at` facts. The fixed product boundary is 60 seconds. A
recent accepted delivery at or above that boundary is anomalous unless its
thread is explicitly a group (`thread_is_direct = false`): Murph may answer a
busy group late or not at all, so group replies count as completed but never
page. Unknown directness stays alertable. An input whose own turn committed
valid `terminal_non_reply_committed` evidence at or before the delivery was
already resolved and does not set that delivery's latency origin. A trace at or
above the boundary with no accepted delivery and no durable consumed evidence
is provisionally resolved only when it has valid
`terminal_non_reply_committed` evidence and the runtime's latest
checkpoint-publication expectation has not elapsed. The expectation includes
the configured idle window plus the bounded idle-maintenance, snapshot
construction/upload, and checkpoint-control envelope. Later dirty work moves it
forward through the attempt-wide runtime milestone; a crashed runtime stops
refreshing it, so the trace becomes unresolved after the last published
expectation. The marker never pretends a reply was delivered or consumes the
mailbox item early. Missing, expired, or chronologically invalid expectation
data cannot hide still-unconsumed work. The terminal and publication-expectation
leaves use max-timestamp merge semantics. Pending-reply admission, foreground
selection, and accepted progress leaves use min-timestamp merge semantics.
Every other latency leaf remains assign-once. For slow completed replies, the
monitor compares
accepted-to-provider-start with provider-start-to-first-visible-response and
reports the larger measured boundary as pre-provider path or provider/assistant
execution. Inputs that arrive during a running turn get later provider
requests, so the earliest provider start in the delivery bounds the
pre-provider path. Missing or impossible provider chronology remains unknown.
For unresolved replies, it separates missing valid terminal evidence
from valid terminal non-reply evidence that still lacks durable checkpoint
acknowledgement. Persisted incident details and alert email contain only these
aggregate counts and durations.
The same five-minute cron also runs the final reply delivery monitor. It
measures work after the final reply exists, not ingress latency. Its population
is accepted `hosted_runtime_linq_delivery` rows linked to a Linq ingress trace.
Unlinked runtime Linq deliveries (scheduled, progress, or preceding segments)
are counted but not evaluated. Telegram is excluded: its terminal reply
evidence is recorded after outbox success, not at an exact provider-acceptance
boundary. Linq `acceptedAt` covers the whole delivery, including every part of
a multi-part send. The runtime reads this timestamp when the Linq send promise
returns successfully; it is a local acceptance observation, not a Linq server
timestamp or member receipt. `deliveredAt` stays a separate boundary and is not
used here.

Post-result child attribution stays in the existing buffered turn-timing rows.
Fixed `turnTiming*Ms` persistence fields separate transcript/marker/session
writes, accepted-target resolution, outbox write-lock wait, dedupe lookup,
intent/provenance writes, receipt repair and the existing diagnostic write.
Outbox fields sum across the final reply's bubbles; `turnTimingOutboxIntentCount`
counts those create/dedupe calls, not newly created intents. The fields are
non-exhaustive nested durations, not additive latency outside their parent.
They contain only finite nonnegative numbers. Missing means unmeasured or
skipped, not zero; a zero may describe an executed no-op.

`turn-delivery-finalized` follows the existing queue milestone and attributes
receipt finalization, first-contact marking and the existing best-effort
terminal diagnostic. `auto-reply-outcome-committed` measures outcome artifacts
and deferred suppression evidence before scan-state persistence. It carries an
existing delivery intent only for a unique single-intent outcome; multi-intent
outcomes carry a count and no arbitrary sibling correlation. These stages are
diagnostic only: neither moves nor substitutes the provider-result, queue,
send or acceptance anchors, and neither supplies acknowledgement authority.

The existing `foreground-delivery-phase-started` row adds fixed optional
numeric attribution for the interval after the most recent automation lane
returns: `turnTimingPreForegroundMs` is the monotonic total,
`turnTimingPreForegroundPreludeMs` covers the intervening foreground/maintenance
classification, `turnTimingDeviceWakeProjectionMs` covers follow-up wake selection,
`turnTimingSystemMailboxWakeProjectionMs` covers the existing mailbox next-wake
read, and `turnTimingProviderCleanupPlanningMs` covers the existing cleanup plan.
The total includes adjacent unlabelled work; children are non-exhaustive. Wake
selection reads the local job store through a module that stays out of the
deferred device-sync maintenance graph, so it never loads provider code on the
reply path. These numbers do not move the existing milestone or delivery
anchors, add calls, flush logs, or change wake/cleanup behavior. The timings
are emitted only on the existing foreground milestone through its queued log
owner. They are diagnostic attribution, not a latency improvement.

The existing Linq dispatch row also includes optional member-channel barrier
child timings: intent/provenance lookup, the foreground watcher stop/drain
callback, the member-channel update prepare/record loop, and next-wake lookup.
Processed and recorded counts describe that loop. These values are nested
within `deliveryMemberChannelBarrierMs`; the barrier is not a pure lock wait.
Blocked, failed or yielded barriers still prevent dispatch and do not fabricate
a dispatch row. No new awaited I/O or synchronous telemetry flush is added.
Old producers remain sparse and readable, and old readers may omit new child
fields without affecting delivery. Coordinate compatible readers before runner
producers to retain the diagnostics throughout rollout.

Each accepted delivery joins exactly one queued final-reply `reply-dispatched`
turn-timing row through the hashed delivery source reference. Two independently
named measurements end at `acceptedAt`:

- provider result: starts at `turnTimingProviderResultAtEpochMs`, the exact
  `Date.now()` instant the engine read when the selected provider result
  returned. It is never derived from the clamped `turnTimingSinceProviderResultMs`.
- final response completion: starts at the Murph-local receipt of Codex's last
  turn-scoped `rawResponse/completed` notification for the selected result. It
  is derived as the anchor minus `turnTimingFinalResponseCompletedToProviderResultMs`,
  a monotonic interval read beside the same anchor. Codex emits that
  notification while handling upstream `response.completed` (pinned 0.160 and
  0.163 alike). The value excludes upstream transit, contains no timestamp from
  Codex, and only the receipt instant is kept; the payload stays discarded.

`turnTimingFinalResponseCompletion` is `observed`, `unavailable` (no raw
completion arrived, as on a cold-resumed thread, because only `thread/start`
can request raw events), `superseded` (later provider output, a tool call, or
context compaction followed the last completion, or the selected answer was
retained from an earlier sampling), or `invalid` (a non-finite or negative raw
interval, never rounded to zero). A missing field means the producer supplied
no observation. No state ever falls back to the provider-result origin.

The budgets are strict initial engineering budgets, not an SLO: greater than
5000 ms for direct or unknown-directness threads, and greater than 9000 ms for
group threads, which adds the intentional four-second draft hold that follows
the first provider result. The origin is not moved past that hold.
The comparison excludes only configured
reply-bubble pauses observed in a unique dispatch row from the same runtime
attempt as the final reply and acceptance. Those pauses must fit inside the
observed foreground phase and provider-result-to-attempt interval. Missing,
invalid, ambiguous, or cross-attempt observations get no exclusion. Both raw
elapsed measurements remain unchanged in the alert; the email names the
excluded duration. Provider time, earlier bubble sends, and timer overshoot
remain in the budget. When a group reconsideration runs, the selected result and its completion come from the
second request. A delivery raises at most one immutable alert. That alert names
each measurement with its status, plus the bounded trigger-origin set.
`createMany` with `skipDuplicates` on the delivery-scoped identity owns dedupe,
and the existing durable sender claim owns sending.

Chronology must satisfy provider result <= Linq attempt <= acceptance; any
violation is `invalid_chronology`. Anchors come from the runtime clock that
wrote them. A delivery accepted by a later runtime attempt (a durable retry or a
checkpoint-first send) is marked `deliveryAttemptRelation: different`, because
the two readings come from different containers. Deliveries inside the
five-minute grace are `pending`. Missing timing after grace is `missing`, or
`timingBeyondRetention` when the delivery's earliest linked ingress predates the
seven-day verbose runtime-log retention. Duplicate source references or timing
rows are `ambiguous`. Timing rows are read for the scanned attempts from the
earliest linked ingress minus a one-minute clock-skew allowance, bounded by
that retention, so a retried delivery keeps its original turn's anchor.
Acceptance is scanned over two hours with a 500-row page. A truncated delivery
page, or an unavailable or truncated timing scan, raises nothing and reports
the scan status.

Old producers without the anchor report `producer_absent` for both measurements.
The runtime also writes one queued `linq-dispatch-entered` row per Linq
provider-dispatch boundary, from each boundary's existing cached entry. Each row
holds monotonic durations since the foreground delivery phase started, send
preparation, the route-authority check, and the provider-entry fence. It also
carries an optional cumulative configured reply-bubble pause duration, reset
between unrelated sequences and incremented only after each wait completes.
It adds no persisted state and does not change pacing. The row also carries
the member-channel pre-dispatch barrier duration, which is shared by
every delivery in that drain rather than measured per delivery. These durations
nest and overlap, so they are not additive. A rejected app card followed by its
text fallback writes two rows, and the accepted outcome carries the fallback's
own attempt time. The alert therefore reports dispatch attribution `observed`
only for a single row and `ambiguous` for more. The whole-delivery
measurements are unaffected. These rows attribute pre-send time only. They add
no direct request, await, guard change, or ordering change; the existing bounded
verbose-log transport batches the extra rows. A log failure cannot reach dispatch.

Fresh conversation mailbox rows observed at an authoritative Web AI
usage-denial boundary receive the assign-once `ai_usage_denied_at` timestamp.
The best-effort write uses database UTC time, updates only unconsumed rows
inside the observed import/consume replay-floor and conversation-high-water
window, and precedes fallible usage-notice delivery. It does not alter gate,
mailbox-consumption, or reply behavior. A chronologically valid denial
timestamp excludes that trace row before the bounded read and
completed-delivery or unresolved-provider grouping only while no later
execution evidence exists. The monitor derives one effective latency origin
from ingress, assistant-input staging, provider start, delivery, and consumption
before applying its 24-hour window and row cap. When all execution evidence
follows the denial, latency starts at the earliest milestone instead of ingress,
including when original ingress is older than the monitor window. An unblocked
row sharing the same delivery remains independently alertable. Missing or
impossible denial chronology provides no suppression. The existing seven-day
trace cleanup requires both original ingress and latest trace activity to be
older than its cutoff, preserving a resumed trace across quiet-hour alert
deferral while still bounding inactive traces.
Durable consumption remains the long-term terminal proof and the rolling-deploy
or best-effort-link fallback after handling is otherwise known.
Accepted grouped Linq replies keep the complete answered mailbox-item set on the
existing outbox intent: replay of the same pending or retryable effect retains
the existing set and adds newly observed items instead of replacing it. The
transition to `sending` freezes that set for the provider dispatch, and later
items receive an uncovered/retryable result rather than inheriting that intent's
terminal evidence. They remain pending until the frozen dispatch settles and a
new follow-up effect can own them. The accepted delivery links every mailbox item
carried by its dispatch; a sending or terminal outbox intent is never widened
retroactively.
One fixed-kind `HostedLinqAlert` row provides the incident claim, provider
idempotency identity, last provider-attempt boundary, and active state. A
healthy scan silently clears the claim so a later incident receives a new
identity, but preserves the last attempt/success timestamps as the cross-
incident pacing floor; the monitor does not send a potentially misleading
recovery message from aged observability data. Every provider attempt,
including an uncertain retry, is separated from the prior attempt or success
by at least ten minutes plus stable bounded jitter. Uncertain retries reuse the
exact incident body and incident-scoped provider idempotency key. That key
remains independent of mutable email configuration. Within Resend's idempotency
retention window, an identical replay deduplicates and a changed payload under
the same key fails closed instead of receiving a second send identity. The
monitor does not claim provider-side exactly-once behavior beyond that external
retention window. Separate incidents carry fresh aggregate evidence and a fresh
checked-at timestamp rather than artificial text variation. The configured
destination is the shared Resend operational-alert mailbox; the historical
`HOSTED_LINQ_ALERT_EMAIL_*` environment names remain its deployment
configuration, but the latency path never sends through or falls back to
Linq/iMessage. Its separately configured IANA operator timezone
suppresses provider sends from 11 PM through 7 AM local time. A stable per-day
delay of up to ten minutes spreads deferred alerts across more than one
five-minute cron tick instead of resuming every alert at the same quiet-hours
boundary. Detection and healthy-state transitions continue while sends are
suppressed. Before provider entry, the monitor re-reads latency health and
operator local time. Recovery or quiet hours at that boundary make no
provider-attempt state change. The subsequent singleton compare-and-swap is
fenced by the candidate row's `updatedAt` version and is the sole admission
boundary: only it enters sending state, increments attempt count, and advances
`lastAttemptedAt` immediately before Resend. The same version comparison makes
a stale recovery coalesce if another incident changed and then restored the
visible status. A known-unsent first alert therefore has no incident or pacing
boundary to carry overnight and later builds current evidence; a blocked retry
whose prior provider call may have succeeded keeps its exact incident body,
idempotency key, and real attempt time. Once a provider call has been admitted,
another healthy scan coalesces against the bounded four-minute send lease rather
than reporting recovery while delivery is still unknown. After the call settles
or fails, or after the lease expires, a healthy scan silently clears sending,
failed, or accepted active state. An admitted request may still complete.
Persisted provider failure metadata contains only the sanitized error code and
HTTP status. Persisted and delivered evidence is aggregate counts and durations
only: no message content, member, phone, chat, mailbox, delivery, or trace
identifiers. The monitor is observability-only: it does not append mailbox work,
signal Temporal, wake Cloudflare, alter usage gates, or participate in
foreground reply ownership.
Mailbox fetch replies carry optional fixed numeric `Server-Timing` metrics.
The Worker's existing web-control response log copies the allowlisted values
into `mailboxWeb*Ms`: auth, parse, transaction start, fence, member, access,
projection, usage, transaction finish, group presentation, crypto, serialization,
and total. Transaction start includes connection admission and BEGIN; transaction
finish includes response projection and commit. Auth includes signature and
replay checks. These adjacent Web phases approximately sum to the Web total.
`mailboxWorker*Ms` separates preparation, Web fetch, response-body read, crypto
context resolution, payload decryption, serialization, and total. Decode success
and failure counts describe inline items only. Web total nests inside Worker
Web fetch; do not add the two totals or call their difference pure network time.
Web initialization before handler entry is outside the Web total.
`mailboxWorkerCallbackPrepareMs` measures URL/header preparation and callback
signing inside the existing Web client. `mailboxWorkerFetchHeadersMs` measures
only its fetch call through response headers; neither field includes response
body consumption. They subdivide, rather than replace, `mailboxWorkerWebFetchMs`.
Cloudflare production clocks advance on I/O, so zero preparation/decrypt time
is not proof of zero CPU cost. Compare HTTP-header wait with Web total to bound
the remaining transport/platform time, not to claim pure network latency.
`mailboxVercelRegions` retains only the bounded region path from `x-vercel-id`,
never its opaque request suffix. Missing or malformed metadata is omitted.
Web's mailbox timing owner additionally records first-module, signed-request age,
query and pool timings; use those existing records before adding more probes.
Missing headers are valid during rollout. No private header text, payloads,
new request, or awaited telemetry is added.

Orchestration phase telemetry is interpreted causally: direct-request routing
ends at the Cloudflare route/auth stamps, stale-fence recovery is the active-wake
and replacement-clear interval, and a direct ensure's own fresh-start steps are
the Worker step durations described above. The outer Temporal-signal-to-runner span is
not a single Temporal activity duration; the direct wake may win before the
Temporal activity begins.

Web direct-wake orchestration timing includes optional `directWakeStartedAtEpochMs`,
`directWakeAttemptCount`, and `directWakeRetryWaitMs`. These describe the whole
bounded wake, while existing direct-ensure fields describe only the last parsed
request. A later failed request still clears an earlier parsed result. Consumers
must accept these optional fields before new Web, Worker, or runtime producers
emit the expanded strict timing shape. These fields grant no execution authority.

The existing Web direct-ensure failure warning adds `transportErrorCode`: a
closed Node/Undici transport code or `unknown`. The private extractor inspects at
most four cause-chain objects, including the outer error, through own data
properties only. Missing, unsupported, cyclic, accessor-backed, or unreadable
evidence stays unknown; messages, addresses, socket metadata, headers, bodies,
and arbitrary codes are excluded. This field distinguishes connection or
transport failures without changing wake deadlines, retries, authority, or
warning frequency. It adds no I/O and does not prove the cause of an older
warning that lacked the field. The composed webhook wake tests cover the
diagnostic alongside unchanged Temporal handoff and failure isolation.

Replacement traces also carry same-call elapsed
scalars for the active wake and exact fence clear. Fresh-start traces carry
elapsed scalars for the parallel workspace read and runtime-store ensure, and
total invocation preparation. The two read durations overlap and must not be
added. Invocation preparation also records four adjacent elapsed subdivisions:
remaining input-read wait, admission preparation, write-fence
binding, and runner-job preparation. These local durations retain their own
values when merged with an older wake's orchestration evidence. Foreground wake
telemetry separates local mailbox-prefetch preparation from the explicit
prefetch-response wait used during checkpoint interruption. The latter covers
the awaited response or rejection before the import owner's existing refetch;
it is absent on paths that do not await that response before import. Prefetch
reuse measures only work performed by the current caller. All subdivisions use
existing in-memory telemetry and add no request or awaited reporting work. Fixed booleans distinguish prior-version targets
and explicit no-child results. These fields are stamped onto the existing trace
payload with no additional I/O. Prefer the same-call elapsed scalars when direct
and Temporal retries may have contributed independently merged epoch
timestamps.

Failed authoritative startup confirmation has one failure-only local
observation because Durable Object RPC does not preserve custom properties on a
thrown error. `Hosted execution container startup confirmation failed.` carries
`runtimeStartupFailureStage`, `runtimeStartupFailureElapsedMs`,
`runtimeStartupConfirmTimeoutMs`, and `runtimeStartupCleanupUnsettled`. When the
validated caller supplied one, it also carries the same opaque
`orchestrationAttemptId` already present on the UserRunner warning so operators
can join the caller deadline to its exact container-local stage. It carries no
user, workspace, message, command, provider, path, URL, prompt, transcript,
argument, payload, health value, credential, environment value, raw error,
stack, or hash. Elapsed time is a non-negative integer saturated at 60,000 ms.
The four container-local stages are `lifecycle_lock_or_state_read`,
`warm_health_or_cleanup`, `cold_start_or_ports`, and
`cold_health_or_finalization`. The cleanup boolean overlays the stage that
triggered cleanup instead of replacing it.

Only when the local cold `startAndWaitForPorts` catch has run, that same warning
also carries `runtimeStartupColdWaitFailure`: `instance_start_aborted` matches
exactly `Aborted waiting for container to start as we received a cancellation signal`
from the pinned Containers SDK 0.3.7 `startContainerIfNotRunning` wait;
`port_wait_aborted` matches exactly `Container request aborted.` from its separate
`waitForPort` wait. The initial wait also probes the port, so these labels identify
SDK cancellation boundaries, not infrastructure allocation versus process-start
root causes. This boundary classification reads only the caught Error's top-level
message, before the existing cancellation-reason restoration and pending/cleanup handling;
it never emits the message. Other errors, non-Errors, unreadable
messages, and changed SDK wording are `unclassified`, not a guessed boundary.
At that same catch, `runtimeStartupColdWaitDirectCause` reads at most the caught
Error's single direct cause. An Error cause with the exact message
`there is no container instance that can be provided to this durable object` is
`native_no_instance`; the exact message `the container is not listening` is
`port_not_listening`. A missing or undefined cause is `absent`; a non-Error outer
value, a present non-Error cause (including null), or any other message is `other`.
A throwing direct-cause access or cause-message read is `unreadable`. The classifier
never follows a nested cause, coerces a value, serializes an error, or retains
cause content.
This is the last available direct-cause observation, not a provider root cause:
a monitor's native no-instance error can be lost while a port-not-listening cause
remains. It establishes no quota, placement, or actual native start count.
`runtimeStartupColdWaitNativeRunning` is the synchronous native `running` flag
at the catch: `true`, `false`, or `unavailable` for a missing, non-boolean, or
unreadable flag. This flag is not health: optimistic `true` does not prove a
healthy or listening process or an `onStart` transition. Message, cause, and native
flag reads are guarded so diagnostics cannot replace the original failure.
All three cold-wait fields are omitted when no cold wait failure has been caught
(including a caller settling before the SDK wait), on noncold failures, on
success, and by older code during skew.
Successful-start timestamps cannot identify a failed SDK wait. The diagnostic
changes no error identity, pending fence, cleanup, retry, or readiness behavior.

A non-OK Web workspace read also retains one failure-only Worker diagnostic
without changing its caller-visible exception or retry behavior. The Durable
Object throws the same plain HTTP-status error immediately and schedules a
bounded inspection of a cloned response under its existing `waitUntil` owner.
`Hosted workspace read failure classified.` carries only HTTP status, whether
the response had the existing forwarded-Web header, a typed retryable boolean
when present, a closed workspace-route error-code allowlist or `unknown`, and a
fixed envelope outcome. Inspection is capped at 4 KiB and one second. Unknown,
missing, malformed, oversized, timed-out, or unreadable bodies collapse to
fixed buckets; response messages, details, arbitrary codes, request or member
identifiers, payloads, credentials, and headers other than the forwarded-Web
boolean never enter the log. The diagnostic adds no retry, request, persisted
state, provider interaction, or user-visible behavior.

The existing UserRunner startup-confirmation warnings add the same bounded
elapsed field and one of two caller-owned stages. `rpc_unattributed` means the
RPC failed, timed out, was unavailable, or returned legacy cleanup-unsettled
without a safely transported local stage; it must never be guessed into a
container-local bucket. `caller_deadline` means the command budget or the outer
startup guard elapsed. The generic
`Hosted runner runtime processing startup confirmation failed.` warning also
records its already-selected closed retry reason. After readiness dispatch, the
UserRunner failure warnings also record the effective
`runtimeStartupConfirmTimeoutMs`; pre-dispatch command-budget exhaustion omits
it because no readiness timeout was assigned. Retry selection, fence
clearing or preservation, cleanup, readiness, and exception/RPC behavior remain
unchanged. Both observations reuse the existing structured logger and add no
awaited I/O, timer, retry, state, queue, or telemetry backend. During skew, an
old RunnerContainer simply lacks the local observation while a new UserRunner
retains `rpc_unattributed`; an old UserRunner
ignores the new local log, so either side can roll back independently.

After at least two hours of natural traffic, aggregate the exact UserRunner
warning by stage, retry reason/error code, and coarse elapsed bucket; aggregate
the exact RunnerContainer failure-only message separately by the same stage
enum and cleanup flag. Cloudflare-owned event metadata may be used internally
to compare failed instances with later runtime-processing acceptance, but only
aggregate counts leave that boundary. Confirm whether the dominant category
still recurs on the deployed revision without synthetic production traffic.
This instrumentation is internal-only: no Product UX review outcome or
changelog item applies.

Fence-attempt diagnostics remain one coherent bundle across replacement races.
When a replacement compare-and-swap loses, UserRunner drops the superseded
fence's observation, active-wake, and replacement-clear leaves before probing
the authoritative record returned by the store. The container entrypoint may
then stamp accepted/finished evidence onto that clean pending wake. At the
initial assistant-runtime import, the invocation-header seed owns overlapping
orchestration leaves; pending-wake timing and non-overlapping caller context are
still preserved. Web keeps the first populated trace leaves, so mixed-attempt
bundles must be prevented at these producer boundaries rather than repaired
after persistence.
The hosted runtime also emits metadata-only phase boundary logs to stdout/stderr
for supervisor correlation. Those phase logs carry fixed-vocabulary phase names
and status plus bounded metadata-only correlation, count, and timing fields. The
Codex completion-timing and action-diagnostics records share a bounded one-way
numeric provider-turn correlation; action diagnostics also retain only progress
call/sent counts and the first call's provider-start-relative timing. A failed
delivery remains derivable as a completed progress call without a sent outcome.
They retain neither a raw provider turn id nor progress text. The
Cloudflare child supervisor treats that output as untrusted: it may summarize
only fixed-vocabulary phase/status pairs plus a supervisor-derived last-phase
ordinal into container failure payloads. It must not trust child-provided
numeric timing fields or copy raw child output, mailbox contents, prompts,
transcripts, provider bodies, local paths, or direct personal identifiers into
parent logs.

Correctness is recovered from the encrypted workspace checkpoint plus mailbox
rows that remain fetchable by the runtime until imported and checkpointed.

## Deleted Protocol

The old run-centric acquire/commit/finalize protocol is intentionally gone from
live code. Do not reintroduce:

- web-owned `HostedRun`
- web-owned `HostedExecutionCursor`
- web-owned turn-input peek/adopt
- Cloudflare acquire/commit/finalize clients
- executor-facing run-drain request/result contracts
- adopted event-result or cleanup-target arrays

Historical completed execution plans may still mention those terms as past
state. Live architecture docs and production code should not treat them as
current primitives.

Linq dispatch-failure Worker logs retain the provider trace ID, request shape,
media-part counts and native-reply presence from existing safe error context.
The existing durable outbox response summary also retains closed-vocabulary
provider field hints and message length. Field hints are lexical schema-name
matches, not an authoritative validation path; raw provider prose remains
excluded. These fields add no log write or awaited provider operation.

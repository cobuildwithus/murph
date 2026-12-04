# @murphai/cloudflare-runner

Cloudflare-hosted execution plane for the hosted Murph path.

`apps/web` is the canonical owner of onboarding, billing, auth, device-sync authority, usage reconciliation, and other hosted product facts. `apps/cloudflare` is the execution-only edge/runtime layer that accepts authenticated execution/control requests, restores encrypted runtime state, invokes workspace-runtime work, and writes the next encrypted workspace checkpoint through hosted-runtime callbacks.

## What This App Owns

- ensure-processing requests (callback-signed from the Temporal orchestrator or
  Vercel OIDC-authenticated direct Linq and Assistant Ask latency wakes from `apps/web`) plus Vercel
  OIDC-authenticated browser/session/status/deletion control requests from
  `apps/web`
- authenticated execution orchestration against the Web/Postgres runtime owner
- native runner-container lifecycle in `RUNNER_CONTAINER` and `NEXT_RUNNER_CONTAINER`
- encrypted hosted workspace snapshots, legacy encrypted artifact blobs, encrypted runner-secrets blobs, and the execution-sidecar blobs needed to run hosted jobs in `BUNDLES`

## What It Does Not Own

- browser or webhook control-plane flows for onboarding, billing, auth, or member lifecycle
- canonical hosted product facts or ledgers outside the encrypted execution workspace, including hosted usage and lifecycle state in `apps/web`
- gateway state or other product truth outside the encrypted workspace snapshot

## Focused tests

`Hosted runtime mailbox fetch finished.` includes `mailboxFetchKind`
(`initial`, `pre-assistant-system`, `runtime-wake-conversation`, or
`runtime-wake-system`) and `mailboxFetchLanes`. Kind is classified from the
request suffix; the raw request identity is never included in this log.

Hosted-local failure status retains at most eight recent runtime log metadata
entries, selected only from the existing level, component, phase and event-code
enums. The formatter omits timestamps, identifiers, free-form errors and all log
payloads; raw stream text still uses its existing redaction path. Unknown enum
values contribute no metadata entry.

Hosted-local barrier and fault-injection controls use the existing member-keyed
RunnerContainer test RPCs to update test-isolate memory before allocation.
They do not reconcile the runtime owner or select a physical runner. Shutdown,
activity expiry, and operation-drop controls still require the selected Postgres
target. These routes exist only in the hosted-local test entrypoint and retain
its environment, signature, and bound-member checks.

Run these commands from the repository root. After installing dependencies in a
fresh checkout, prepare the Web-owned Prisma client before running the standalone
Cloudflare typecheck:

```bash
pnpm --dir apps/web prisma:generate
pnpm --dir apps/cloudflare typecheck
```

Cloudflare's hosted-runtime Web test helpers import that generated client.
Repeat generation after changing the Prisma schema. The root typecheck and
`pnpm --dir apps/cloudflare verify` already prepare it; app-local `typecheck`
remains a no-emit check so prepared parallel verification does not regenerate
shared inputs.

To run one Node workspace test, pass its repository-relative filename directly
to Vitest:

```bash
pnpm exec vitest run --config apps/cloudflare/vitest.node.workspace.ts --no-coverage apps/cloudflare/test/workspace-snapshot-local.test.ts
```

The Containers helper uses a separate configuration and has its own command:

```bash
pnpm --dir apps/cloudflare test:node:containers-helper
```

Use `pnpm --dir apps/cloudflare test` for typecheck and both complete Node
suites, or `pnpm --dir apps/cloudflare test:node` for both suites alone. These
composite commands do not apply positional file filters to every stage: a
filename reaches only the final Containers helper command, while the Node
workspace still runs in full. Use the direct invocation above for focused
workspace proof.

## Worker startup profiling

Profile the Worker's global-scope startup locally with the pinned Wrangler:

```bash
pnpm --dir apps/cloudflare worker:startup:profile
```

The command passes `--containers-rollout=none` to Wrangler's nested deployment
**dry run**, so it neither builds container images nor deploys anything. It uses
the checked-in Wrangler configuration directly, preserving the entrypoint,
compatibility flags, and bundling options without a scratch config copy. Docker
and production credentials are not required.

The profile is written to the ignored
`apps/cloudflare/.tmp/startup/worker.cpuprofile`; each run replaces that file.
Open it in Chrome DevTools or VS Code to inspect the flamegraph.

Compare alternating runs of the baseline and candidate on the same machine,
excluding idle samples from CPU totals. `--worker=<multipart-bundle>` can reuse
an existing Wrangler upload bundle for repeated measurements. Keep raw profiles,
bundles, and source maps local; they may contain filesystem paths. Local timings
identify initialization costs but do not predict production latency.

Browser replica parsing imports the public experiment-outcome contract leaf;
vault sharing imports the public sleep-session leaf. Their original contract
exports remain aliases of the same schemas. Keep the broad contracts schema
module outside the emitted Worker graph when adding startup dependencies.

The Node runner owns one internal HTTP connection pool across invocations,
with a five-minute idle ceiling and shorter server keep-alive hints respected.
It applies only to the existing internal hostnames; public/provider requests
keep native fetch defaults. Hostnames, request authority, aborts, timeouts, and
retries retain their existing owners. There is no DNS cache or keep-alive traffic.
Internal success logging keeps Web forwarding/completion and correlated mailbox
phase timing; duplicate runtime/intercept start and success records are omitted.
Non-OK responses, transport failures, and authority rejections remain logged.

The resource client's media, orphan, and replica contracts already belong to
the Worker's eager graph. Keep those imports static: dynamic imports preserve
unused exports from their shared dependencies and increase startup work.
Response-card authoring schema builders are also marked pure at their owner, so
runtime consumers omit their unused JSON Schema conversion work.

## Route Surface

Every HTTP fetch response, including private media, redirects, HEAD, missing
routes and mapped errors, receives `X-Robots-Tag: noindex, nofollow, noarchive,
nosnippet, noimageindex` at the outer Worker boundary. WebSocket upgrades pass
through untouched. There is deliberately no `robots.txt` disallow: a crawler
must be able to fetch a URL to see its noindex, and a disallowed URL can still
be listed bare from a link elsewhere. These directives do not replace
capability checks.

Public routes:

- `GET /`
- `GET /health`

Internal control routes:

- `POST /internal/users/:userId/runtime/ensure-processing` is the idempotent
  processing adapter; it accepts either the Temporal orchestrator's callback
  signature or web's Vercel OIDC credential for the direct-wake latency
  hint (dispatched by presented credential, never falling through a failed
  one), records which trigger won as the `triggeredByWebDirect` orchestration
  latency leaf, and starts, wakes, or accepts a pending runtime wake for only
  the bound user's runtime. Both credentials receive the real accepted-or-retry
  result after start/wake intent is accepted, not after the runtime reaches
  idle; the direct path does not hide that result behind Worker `waitUntil()`.
  The server-derived direct marker plus a valid direct-ingress attempt identity
  lets foreground/default work exact-abort and replace active system-mailbox
  work. Once the child acknowledges that abort, the runner keeps its outer
  transport alive until the child settles its current atomic persistence
  boundary; only then can the foreground replacement take the fence. A stale,
  failed, or unavailable child abort keeps the existing fail-closed outer
  cancellation. Callback-signed Temporal/default work retains the cooperative
  wake-and-retry behavior.
- `POST /internal/users/:userId/browser-vault/session` creates an encrypted browser-vault read session for the latest web-owned replica ref
- `GET /internal/users/:userId/status`
- `GET /internal/temporal-worker/binding-admission` authenticates the existing
  callback signature without a member binding, consumes its replay nonce, and
  returns only the production `bindings-v1` owner/key identity needed before a
  versioned Temporal worker may register pollers. The response is `no-store`.
- `POST /internal/deploy/container-smoke` is a signed deploy-verification callback, not a product control API

The supported worker HTTP surface stops at those narrow control routes, the
binding-admission and deploy-smoke callbacks, and the public banner and health
checks.

The retired `POST /internal/users/:userId/runtime/shell-prewarm` endpoint returns
404 without resolving a runtime owner. Its client and Durable Object RPC
compatibility methods are removed. Current Web sends no typing, routing, or
instant-start shell hints; older Web's best-effort helper tolerates the optional
failure. The coordinator owns pristine global prewarming, and durable mailbox
signaling plus the post-Temporal direct ensure retain their existing behavior.
Deployment and rollback constraints remain in
[DEPLOY.md](./DEPLOY.md#retired-member-shell-prewarm-transport).

### Unified runner fleet and ready inventory

All fresh member execution uses the selected globally eligible runner target,
`RunnerContainer` or `NextRunnerContainer`. Deployment prepares the inactive
target before promotion; both use the same lifecycle implementation. See
`DEPLOY.md` for preparation, exact-image admission and drain ownership.
Warm and cold allocations use the same opaque target identity and lifecycle.
`HOSTED_EXECUTION_STANDBY_TARGET` selects the number of pristine ready slots:
its default is `2`, and valid values are integers from `0` through `32`. This is
one global inventory, not a separate target in every region. During the
overnight quiet window (`01:00`–`06:00 America/New_York`), effective ready
inventory drops to `0` so idle standby slots drain and retire cleanly; normal
refill resumes at `06:00 America/New_York` on the scheduled coordinator tick,
while any overnight foreground message falls back directly to the same cold
allocation lifecycle.

`HOSTED_EXECUTION_STANDBY_MODE` controls inventory only:

- `off` (the default) retires coordinator-owned slots and advertises none.
- `shadow` maintains and measures the configured inventory without allocating it.
- `allocate` offers ready slots to authenticated foreground conversation work.

Only fence-free `default` work from validated Web-direct ingress or an
authenticated request carrying `conversationWorkPending: true` may claim a slot.
Temporal derives that fact from fresh admitted conversation lag. Background-only
work reuses its own warm target or starts a cold target in the same fleet.
A missed or unavailable claim falls back to that same cold allocation lifecycle.
An admitted foreground claim can retire an unlaunched background owner. The slot
cancels readiness before acquiring its retirement lifecycle lock; exact native
stop and Postgres release must settle before foreground obtains a replacement.
If background launch preparation already won, foreground wakes that same child.
See [runtime ownership](../../agent-docs/references/hosted-postgres-runtime.md)
for the transaction boundary and mixed-version deployment proof. The finished
migration endpoint has no current Worker or runner caller; owner/resource
responses retain terminal `cutover: "postgres"` for old readers, allowing either
deployment order. Existing snapshot and DO cleanup remain active.
Each claim immediately fills a deficit using any free preparation lane, including
while another preparation is pending. At most two preparations run concurrently;
SQLite reservations and recovery alarms retain reset and retry ownership. The
coordinator owns only pristine inventory and abandoned handoff cleanup, not member
execution or capacity leases.
The public banner and health response expose the effective mode, and deployment
smoke checks the newly deployed Worker version against the rendered mode.

Standby uses ordinary container startup and health, then verifies the exact release,
bundle/source fingerprints, architecture, and pristine job counters. Heavy runtime
hydration begins automatically at startup; standby does not wait for it or launch a
throwaway Codex process. Actual invocation joins hydration through the normal path.
Full Codex and CLI validation stays in deployment smoke. Its health receipt remains
compatible with preceding Workers that still request a per-slot preflight; their
legacy readiness query is ignored and runs the full smoke. Global eligibility
imposes no ENAM health requirement.
The coordinator checks every preparation and reproof's reported image pair against
its own environment for that slot's release; a mismatch uses the existing drain
and refill path, even if the slot's older Worker still considers the image ready.
Periodic health rechecks leave ready slots claimable, including a target of one.
They observe the existing process directly without the binding lifecycle lock or
SDK auto-start. The coordinator advances the existing check deadline and applies
a result only while the exact slot remains ready inventory: a racing claim wins,
and late success, failure or timeout cannot restore or retire its handoff. Failed
unclaimed checks use existing fenced retirement, and the same bounded preparation
lane then reserves their refill; a failed fresh preparation keeps its retry
backoff. A pristine slot also reports its own container stop or error, and a slot
that is still ready inventory is retired and refilled the same way. Reports are
best effort; periodic rechecks remain the backstop. Rechecks preserve activity
renewal; initial preparation still owns startup and full pristine proof.
Existing persisted provisioning rows continue through ordinary preparation after
a reset or Worker upgrade. This Worker-only correction uses the existing container
health response and needs no Web or container-image protocol change.

No member, workspace, or provider credential enters a slot before binding.
The member-specific resident Codex process starts after encrypted-workspace restore.

The Postgres runtime owner persists the exact opaque target before binding it once to the
member and handoff. It then owns the normal write fence and workspace execution.
A durable binding alone is not reuse proof: the container must validate the exact
identity and prove native warmth in the same bounded RPC. Unknown binding,
foreign identity, or unsettled retirement keeps the target pending and starts
no successor. Terminal retirement stops the native container and scrubs member
identity. A used target never returns to inventory or changes members.

Existing exact-user and ENAM standby targets retain their original namespace and
identity for recovery. New allocations do not create either legacy target shape.
Deployment uses one total fleet budget and an explicit temporary reservation for
the legacy standby application; see [deployment migration](DEPLOY.md#unified-fleet-migration-and-rollback).

When evaluating cost, separate pristine inventory from member-bound execution.
A container instance can wait unbound before a member claims it; attributing its
entire daily bill to that member overstates their execution time. Correlate the
instance's billing intervals with the exact attempt's admission and completion,
and keep boundary intervals and unmatched usage explicitly unassigned. Use
Cloudflare's `containersUsageAdaptiveGroups` for billing estimates and
`containersMetricsAdaptiveGroups` for application resource behavior; the latter
excludes platform overhead. See the [metrics contract](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-container-metrics/).

Fixed ready inventory incurs reserved memory and disk charges even without
foreground demand. Its allocation budget is approximately `target × 24` hours per
day, plus replacement/preparation overlap. `off`, or a target of zero, uses the
existing safe inventory retirement and cold-allocation path; it does not delay
device webhook admission. Evaluate foreground cold-start latency before changing
that production policy. Expiring slots while retaining the same fixed target
merely triggers replacement, rather than reducing reserved capacity.

For sizing comparisons, calculate active CPU seconds separately from allocated
GiB-seconds and GB-seconds using [current pricing](https://developers.cloudflare.com/containers/platform/pricing/).
The current cost-reduction work preserves two vCPUs. Custom sizing must satisfy Cloudflare's [instance constraints](https://developers.cloudflare.com/containers/platform/limits/),
including the minimum memory per vCPU. Re-measure useful-work duration and tail
latency when reducing CPU; low average utilization alone does not establish an
equivalent runtime. Configuration or simulated savings are not deployed savings.

Hosted assistant delivery recovery comes from the encrypted local runtime outbox state inside the workspace checkpoint plus web-owned hosted-runtime logs/status.
The runner container sends runtime internal Worker requests to normal virtual hosts such as `results.worker`, `runner-control.worker`, and `web-control.worker`. Cloudflare Container outbound interception routes those requests back into Worker-owned handlers, using the runtime write-fence headers as authority. After returning a successful invocation result, the container entrypoint clears the invocation's wake and abort pointers and cleans request transport, then sends the exact result, attempt, and generation through `runner-control.worker` to the Postgres runtime owner. Active work remains counted until that completion callback settles, preserving admission and shutdown-drain fencing. Web applies the existing exact completion compare-and-swap, so an activation reset cannot strand a completed write fence and a successor cannot race a process that still reports busy. The ordinary outer result remains the normal completion path; the one-second best-effort receipt logs `recorded` or `not_recorded` and never changes that result. Optional closed receipt reasons classify an already-completed generation only when the owner has `completedAt`, is idle, and has released its attempt (the warm target may remain); a strictly newer generation means only `superseded`, not completion or delivery. These obsolete callbacks remain `completed: false` / `not_recorded` and log at info. Unconfirmed owners, native receipt mismatches, canonical completion rejections, malformed receipts, HTTP/transport errors, and timeouts remain warnings. Boolean-only receipts stay compatible across Worker/container versions; missing or unknown reasons never suppress a false-receipt warning, and reasons cannot override successful completion. No recovery queue, alarm, poller, persisted promise, or second state owner is added.

The shared canonical completion publisher additionally emits one failure-isolated info observation per existing call after it settles: `runtimeCompletionCaller` is `runtime_callback` without native settlement evidence or `native_invocation` when the call supplies the settled target. The latter includes exact native-receipt reconciliation and does not exclusively identify the outer supervisor. `runtimeCompletionOutcome` is `updated` for an acknowledged canonical update, `not_updated` for a settled non-update, or `unconfirmed` when the call throws. The event reuses `workspaceAttemptId` correlation; user identity is handled by the existing structured-log redaction. It contains no target, generation, error text, or payload and adds no I/O, retry, timer, or control decision. Join this observation to callback warnings on the exact attempt: a newer attempt cannot prove the older one completed, and canonical acknowledgment does not prove message delivery. Missing observations on older Workers or unexercised paths remain unknown.
Shared runtime ports cannot supply raw Web-control methods or paths. They must use a branded route descriptor from the same registry that derives the Worker proxy allowlist; bounded query-bearing and device-connect variants can only bind to an already-registered pathname. Cloudflare typecheck rejects an unregistered caller at compile time, and the Node route-contract suite enumerates the registry to prove each exact method/path is allowed while the opposite method and path variants remain blocked.

The existing `Hosted runtime control-plane response returned invalid JSON.` warning
includes `responseMimeCategory` (`missing`, `json`, `html`, `text`, `other`) for
non-device responses too, including sensitive bodies. It categorizes only the
server-declared `content-type`, without logging raw header values; it does not
prove body contents or root cause. This is failure-only enrichment: no new events
or success log volume, and no changes to snapshot-only fields. Follow up on natural
traffic using a fixed 24-hour UTC window after rollout (`start <= timestamp < start + 24h`):
filter `component = "hosted.runtime.control-plane"` and
`message = "Hosted runtime control-plane response returned invalid JSON."`, then
count by `details.path`, `details.responseStatus`, and `details.responseMimeCategory`.
Include the production runner-container application streams as well as the Worker;
container records identify their application through `$containers.applicationId`.
An absent field is unknown, not `missing`; zero matches do not establish health.

The phone-call start port is one bounded `web-control.worker` callback into `apps/web`; its protocol floor is 45 seconds even when the generic web-control timeout is 30 seconds, so the web-owned 40-second aggregate deadline finishes before the caller gives up. Deploy and prove convergence of this 45-second Cloudflare caller before deploying a web build with the 40-second deadline. The longer caller is backward compatible with older web builds; an old 30-second caller is not compatible with the 40-second web deadline, so Cloudflare cannot be rolled back below 45 seconds while that web build is active. Retell credentials and provider calls remain web-owned and are never forwarded into the runner.

Custom connections use `connections.worker/v1/<id>/<generation>/<catalog>/mcp`.
The POST-only relay reads member and write-fence authority from ContainerProxy,
rejects absent or retiring authority, bounds request bodies to 256 KiB, and
signs the matching Web gateway callback. Caller headers are discarded; only
response status, body and content type return to the container. Web owns
credentials, approval and current member/version admission.

The invocation-local `customConnections` port lazily reads the allowlisted
`POST /api/internal/custom-connections/manifest` once, at the first eligible
personal ordinary hosted turn, unless the invocation job already carried a
preloaded `customConnections` manifest from a fresh committed `claim` (ordinary
unfenced `GET /api/internal/hosted-workspace` omits it); an absent preloaded
field falls back to the POST, and old-Web 404 means an empty manifest. The
non-empty manifest joins the assistant contract fingerprint, so catalog, generation
and connection changes use the existing fresh-thread path; empty manifests preserve
pre-feature thread identity. Only eligible non-empty manifests add MCP mounts.
The hosted workspace permission profile denies the resolved Codex home, carving
host-owned config out of writable temp roots. Empty MCP maps cannot clear ambient
Codex configuration. Unknown manifest fields are stripped for Web/runtime deploy
skew; all known-field bounds remain enforced. Public fetch rejects internal hosts on its
initial URL and every redirect hop. Deploy compatible Web routes first, then
Worker/runtime; keep the feature allowlist disabled until both converge.

`murph.plan_usage` uses one allowlisted signed `web-control.worker` callback.
Cloudflare transports and validates the strict result but owns no billing or
usage truth and has no billing mutation authority. The current runner opts into
`subscriptionActionQuote`, which is current terms for an explicit member
request rather than a recommendation or consent. The usage-thresholded
`recommendedAction` remains separate and may carry the exact first-party
`add_usage` Settings handoff.
`murph.labs` uses one allowlisted signed `web-control.worker` callback for live
read-only `search`, `show`, and ZIP `locations` requests. Cloudflare transports
and validates the strict normalized result but owns no Junction credential,
catalog, query history, ZIP persistence, provider interpretation, or commerce
authority. The capability is optional and is registered only in verified
private direct turns.
`murph.subscription` uses the same write-fenced, allowlisted callback boundary
for one input-bound subscription action. Cloudflare validates and transports the
strict result but owns no plan facts, action claim, payment URL, or billing
mutation logic. Web durably claims the first action on the accepted input's
existing mailbox row.
The established optional quote remains compatible with older runners that send
the empty request. The `add_usage` recommendation is a new strict union member:
deploy the Cloudflare parser that accepts it before Web can emit it. Roll back
the Web producer before rolling Cloudflare below that consumer version.
The usage-record callback may also transport one bounded Linq group delivery
target captured from the accepted mailbox input. The target includes the
existing thread-route authority and is advisory to web-owned accounting; the
Worker does not resolve, persist, or authorize an alternate recipient.
The runner container also uses Cloudflare HTTPS outbound interception for hosted provider egress. OpenAI, Mapbox, Linq, Telegram, hosted data API, and Workers AI transcription real credentials stay in Worker env. Native provider clients receive SDK placeholders. The Worker resolves platform-supplied `ctx.containerId` and `ctx.className` to the exact controller and reads its immutable member binding, registered invocation context, and usage-settlement state before injecting the real upstream credential. The ordinary path needs one native RPC and no Web authorization callback. Completion and native retirement deny new effects; already admitted effects may finish. Legacy credentials and caller-supplied headers do not grant access. Recipient binding, journaling, and idempotency remain runtime responsibilities. The Worker constrains Codex-native managed OpenAI search to exact `POST /v1/alpha/search`, constrains Linq to the runtime route matrix (`GET /phone_numbers`, `GET /attachments/:id`, `POST /attachments`, `POST /chats`, `POST /chats/:id/messages`, `POST /chats/:id/voicememo`, `POST /chats/:id/typing`, `DELETE /chats/:id/typing`, `POST /chats/:id/read`, `POST /messages/:id/reactions`, `DELETE /messages/:id`), constrains Telegram to its explicit operation allowlist, including `sendRichMessage`, constrains Mapbox to read-only GET allowlisted path families, and strips runtime authority headers before upstream provider egress leaves Cloudflare. Runtime code does not call Linq's contact-card provider endpoint directly; first-contact native contact-card sharing stays web-owned. Hosted generated-image turns call OpenAI through native container authorization, persist the validated bytes as a canonical vault capture, and return private `vault_image` media. Final message delivery reloads and hash-verifies those bytes, then uses Linq's attachment upload or Telegram multipart `sendPhoto`. Linq group-avatar mutation is the narrow URL-only exception: after preflight, the write-fenced Worker route stores one deterministic application-encrypted R2 object and returns an opaque at-most-one-day capability on Murph's fixed Worker origin directly to the runtime provider boundary. The capability reveals no member id, R2 key, storage namespace, or image hash; the public Worker route decrypts and verifies the object and returns `private, no-store`. Retries reuse the deterministic object only while its original 24-hour lifecycle window remains, and each capability expiry is capped at that object's lifecycle boundary. At or after the boundary, the Worker replaces the same deterministic key before returning a newly bounded capability; the R2 lifecycle and account deletion still own cleanup without relying on Linq fetch acceptance. The URL is not response media or model-visible state. The platform container coordinates select the existing native authority; neither request headers nor caller-supplied container names can select another member. Unknown egress currently passes through during migration and logs only sanitized method/host/path metadata. Adding a new hosted provider API, method, or runtime tool that calls an intercepted provider is not complete until this egress boundary and its regression tests allow the exact upstream operation. Updating the Codex pin additionally requires a source-manifest review: required CI resolves `rust-v<version>` from OpenAI, verifies its exact commit, which pins the `codex-rs` tree (including provider APIs and Guardian Decisions), and then uses native binary scanning only as cross-platform corroboration. The test-only inventory cannot generate or widen the Worker policy.
Hosted Linq container requests use the canonical HTTPS API base even when the
Worker has a custom `LINQ_API_BASE_URL`. The existing outbound handler maps that
canonical request to the Worker-owned upstream and injects the provider token.
This matters for local providers: Cloudflare only intercepts outbound ports 80
and 443, so forwarding a random local HTTP port to the container bypasses that
boundary. Ambient host execution retains its configured upstream. The composed
provider-egress test uses generated runner env, the production card client and
provider-fetch handler, and a strict loopback HTTP provider; the isolated
`provider-egress-token-bridge` journey covers actual container interception.
See [Cloudflare outbound traffic](https://developers.cloudflare.com/containers/guides/outbound-traffic/).

The container supervisor sets `CODEX_CA_CERTIFICATE`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, and `CURL_CA_BUNDLE` to Cloudflare's runtime interception CA path, and direct invocation builds the runtime config from an explicit frozen supervisor env, preserves those CA bundle pointers plus Cloudflare-managed proxy env needed by hosted-local Containers egress interception, and still blocks operator-only process-control env plus user-supplied proxy overrides.

Root `pnpm dev` starts the same local Cloudflare container path and uses the image-owned `codex app-server` runtime with direct OpenAI configuration routed through the Worker intercept. There is no host Codex bridge for normal hosted-local execution: `MURPH_DEV_CODEX_APP_SERVER_PROXY_TOKEN` and `MURPH_DEV_CODEX_APP_SERVER_PROXY_URL` are rejected by the Cloudflare runner env policy. Generated local env files are treated as secret material and must provide `HOSTED_ASSISTANT_PROVIDER=openai` plus the Worker-owned `OPENAI_API_KEY` secret; the raw key is not copied into direct runtime env.

## Storage Contract

- The live v2 workspace snapshot is one encrypted zstd-compressed tar object under `users/<namespace>/workspace-snapshots/<snapshotId>.snapshot.enc`. The container uploads that object directly to the canonical ENAM R2 bucket through a short-lived presigned `PUT` URL minted by the Worker, and restores through a presigned `GET`; Worker routes carry JSON session/presign/complete metadata only and never receive the snapshot body. This v2 format is a greenfield zstd hard cut: gzip v2 refs are not produced or restored.
- V2 snapshot creation validates the planned durable-root entries, then streams `tar -> zstd -> AES-GCM` into the encrypted object. Creation uses zstd level 3 with two compression workers and a bounded 128 MiB long-distance window (`--long=27`), allowing repeated cache/ledger bytes farther apart than the default 4 MiB history to share compressed references without level-9 checkpoint CPU cost, and automatically switches back to level 9 once unpacked bytes reach half the encrypted size cap so near-limit workspaces stay checkpointable. The existing idle checkpoint pays the compression cost; restored contents and snapshot selection are unchanged. The window stays within the existing zstd decoder default, so both older short-window and new long-window snapshots remain readable without a ref migration or decoder flag change. Compression and decompression use more memory; independent compressed media may not shrink. See the synthetic comparison in `scripts/benchmark-workspace-restore.md` before making latency claims. Restore treats v2 snapshots as first-party authenticated artifacts: it verifies the encrypted object size/hash, AES-GCM tag, and plaintext compressed archive hash, extracts once into a temporary root, then swaps that root into place. Restore does not re-list tar members; a valid encrypted snapshot is trusted as output from the snapshot writer.
- Ordinary inbound hosted video bytes are not portable workspace state. Snapshot planning excludes normalized video paths derived from validated canonical inbox captures even while accepted input still protects the local file; invalid capture metadata fails planning closed. Unprotected videos are immediately eligible for the existing atomic inbox-retention cleanup, while explicit canonical event raw references remain the durable-save exception.
- Live workspace restore and checkpoint construction accept v2 refs or null bootstrap state. Legacy ref decoders and object cleanup remain for retained orphan metadata; canonical write receipt artifact recovery remains supported.
- Managed snapshot completion returns HTTP 409 when its upload, owner, or byte identity does not match the admitted receipt. Rejection happens before multipart completion, object reads, or checkpoint publication; resource transport and storage failures remain errors rather than conflicts.
- Separate encrypted objects hold runner-specific secret overrides and other execution-only sidecar blobs so those runtime artifacts do not force workspace rewrites.
- Durable Object SQLite stores execution coordination only: lease and stale-result fencing, alarm hints, timestamps, and short-lived direct-R2 upload sessions without persisted presigned URLs. Canonical mailbox ordering, workspace checkpoint refs, redacted status/logs, and mailbox lag stay web-owned; snapshot refs come from hosted-runtime workspace control responses and may be kept only as an in-memory warm cache.
- A valid workspace-CAS snapshot is not discarded because web observes newer conversation input. Current web commits the request snapshot, redacted watermarks, and wake projection as one prefix and may return `conversationInputAhead`; a live default-mode runtime imports through the existing foreground path, while retention-only work or shutdown leaves the durable mailbox row for reconciliation. The runner performs no post-upload wake discard and no metadata-only shutdown resnapshot. If shutdown follows a real import that staged assistant input, its ordinary dirty checkpoint carries a due assistant wake so restore can run it. Handling for an old web deployment's `foreground_pending` checkpoint response remains compatibility-only.
- Hosted raw email payloads now live under the encrypted, root-independent `hosted-email/messages/{storageNamespaceId}/` prefix. Raw blobs and their encrypted recovery refs carry an R2 lifecycle backstop under `hosted-email/messages/` that makes them deletion-eligible after 24 hours, while account-deletion cleanup removes the same user prefix directly. Normal worker deploys reapply that checked-in lifecycle rule before `wrangler deploy`. Removed pre-launch root-derived raw-email paths are unsupported under the greenfield hard cut; the same lifecycle prefix bounds any transient leftovers.
- Account deletion removes user-scoped R2 objects from the canonical ENAM bucket, then destroys the warm container before deleting Durable Object state. It proves the bucket stably empty, clears the alarm, and calls Durable Object storage `deleteAll()` after the SQL owner check; already-absent SQL state is idempotent success, while missing `deleteAll` support or any R2/container/state failure remains incomplete so web's durable cleanup receipt retries it. The response carries explicit `deleteAllCompleted` evidence; web must treat a legacy response without that field as pending. Deploy this Worker before the receipt-producing web release and do not roll Cloudflare below this capability while those receipts can run.
- Other encrypted execution blobs remain owner-cleaned or durable by design, including workspace snapshots, legacy artifact blobs, and runner-secrets blobs. Hosted device-sync runtime authority stays in `apps/web` behind narrow signed callbacks.
- Hosted R2 uses one canonical production bucket in ENAM and one isolated preview bucket for all runtime reads, writes, presigns, lifecycle rules, restores, and account deletion. Deploy preflight requires both buckets to be ENAM Standard. The retired OC region has no Worker binding or runtime role.
- Runtime domain-root material comes from a signed web callback as ingress/runtime
  envelopes only. Cloudflare verifies the GCP KMS authority signature and unwraps
  the automation wrap with the matching ML-KEM-768 or legacy P-256 private key.
  GCP KMS decrypt credentials stay on Web.

## Worker Contract

Bindings:

- `DATABASE_HEALTH_MONITOR`, one environment-scoped SQLite Durable Object for
  production database metric history and alert admission
- `DEVICE_WEBHOOK_QUEUE`, encrypted non-canonical burst transport with one
  serial consumer and an encrypted dead-letter queue
- `DEVICE_WEBHOOK_DLQ`, producer binding used only for encrypted dead-letter
  Queue metrics
- `DEVICE_WEBHOOK_QUEUE_MONITOR`, one environment-scoped SQLite Durable Object
  for five-minute Queue-health observations and restart-safe operator paging
- `OPENAI_AUTHORIZATION_ALERT_MONITOR`, one global SQLite Durable Object for
  privacy-safe authorized OpenAI upstream 401/403 incident paging
- `RUNNER_CONTAINER`
- `BUNDLES`
- `CF_VERSION_METADATA` version metadata binding, used by deploy smoke to prove the requested Worker version actually handled the request
- optional `HOSTED_EMAIL` native `send_email` binding for outbound hosted email

Required worker secrets:

- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK`
- `HOSTED_DATABASE_ALERT_LINQ_CHAT_ID`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_SERVICE_TOKEN`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_SERVICE_TOKEN_ID`
- `HOSTED_LOG_FINGERPRINT_SECRET`
- `HOSTED_PRIVATE_MEDIA_CAPABILITY_SECRET`
- `HOSTED_R2_PRESIGN_ACCESS_KEY_ID`
- `HOSTED_R2_PRESIGN_SECRET_ACCESS_KEY`
- `HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK`
- `LINQ_API_TOKEN`
- `MURPH_DATA_API_KEY`
- `OPENAI_API_KEY`

`MURPH_DATA_API_KEY` authorizes the Worker-to-web hop for the internal
`http://murph-data-api.worker/api/foods` and `/api/supplements` runtime
endpoints. The key stays Worker-owned and is never forwarded into hosted runtime
env. Hosted web must have `MURPH_LABELS_DB_URL` before serving either
`/api/foods` or `/api/supplements`; `MURPH_SUPPLEMENT_DB_URL` is not a runtime
fallback.

Required worker vars:

- `HOSTED_DATABASE_ALERT_ENABLED=1` in production only
- `HOSTED_WEB_BASE_URL`
- `HOSTED_EXECUTION_VERCEL_OIDC_TEAM_SLUG`
- `HOSTED_EXECUTION_VERCEL_OIDC_PROJECT_NAME`
- `HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION`
- `HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM`
- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID`
- `HOSTED_CRYPTO_ENV`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_BRANCH_ID`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_BRANCH_NAME`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_DATABASE_NAME`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_ORGANIZATION`
- `HOSTED_R2_PRESIGN_ACCOUNT_ID`
- `HOSTED_R2_PRESIGN_BUCKET_NAME`

Optional hosted crypto compatibility inputs:

- GitHub Environment variable
  `HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON`
- GitHub Environment secret
  `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON`

These inputs add non-active verification/decryption material; the required
single-key variables remain the active generation. Follow the reader-first
standby preload and future activation boundary in `DEPLOY.md`.

`HOSTED_WEB_BASE_URL` must be an origin-only hosted web URL. Do not configure a
subpath such as `https://example.test/app`; the worker appends its own internal
callback routes to that origin.
Production deploy preflight also requires `HOSTED_WEB_PRODUCTION_BASE_URL` and
rejects a production Worker when `HOSTED_WEB_BASE_URL` does not match that
production origin or when callback origins use HTTP, localhost, Docker bridge,
loopback, preview/development, or private-network hosts. The GitHub workflow
runs that preflight before artifact preparation; the local `deploy:worker`
path also runs it inside the apply step before artifact validation and upload.

### OpenAI authorization alert monitor

Only an HTTP 401 or 403 returned by OpenAI after provider-egress authorization
succeeds and the Worker injects `OPENAI_API_KEY` reports to the fixed
`production` Durable Object. The RPC carries exactly `{ status, observedAtMs }`;
it carries no member, request, runner, attempt, prompt, body, path, model, URL,
response, header, token, or other identifier or payload detail. Murph-local
credential, route, and authorization failures, transport exceptions, other
providers, and every other upstream status do not touch this namespace. The
report is failure-isolated and is deferred with the request `waitUntil` when
available. When the Containers outbound context cannot own the promise, only
the failed 401/403 path awaits the short Durable Object admission before
returning the original upstream response unchanged. Successful OpenAI egress is
unchanged.

`OpenAiAuthorizationAlertDurableObject` reuses the existing `LINQ_API_TOKEN` and
the two existing database-alert direct operator chats. It persists the first
page, coalesces repeats, retries the exact pending message and idempotency key
after five minutes, admits at most one hourly reminder on a fresh failure, and
closes after 15 quiet minutes without sending a recovery message. Native Durable
Object alarms own retry and quiet handling; the existing five-minute Worker cron
is unchanged. Production binds `OPENAI_AUTHORIZATION_ALERT_MONITOR` to the class
through append-only SQLite migration `v6`. This adds no secret, recipient, cron,
queue, route, service, or member-facing message.

### Production database-health monitor

The Worker cron `*/5 * * * *` calls the singleton
`DatabaseHealthDurableObject`. It uses PlanetScale's documented
[HTTP service discovery](https://planetscale.com/docs/postgres/monitoring/prometheus-postgres)
and [Postgres metric names](https://planetscale.com/docs/postgres/monitoring/prometheus-metrics-postgres)
to retain 30 days of:

- PgBouncer oldest-client wait and waiting-client count;
- the most saturated primary pod's current PgBouncer-to-Postgres connections
  against `max_connections`, plus server-pool state counts;
- primary Postgres connection states and total utilization; and
- per-region connection-error counters and positive deltas for direct port 5432
  and pooled application port 6432.

Each retained sample stores both the scheduled Cron slot and the actual
post-collection check time. Legacy rows expose a null check time rather than
pretending the scheduled slot was the collection instant. Primary-only
Postgres and PgBouncer families require the provider's explicit
`planetscale_role="primary"` label; missing role metadata makes that family
incomplete instead of treating mixed or replica data as primary.

Postgres connection-state series with empty or omitted state labels retain their
observed counts under the empty state key. They contribute to total utilization
without inventing a named state or discarding other states. This follows
[Prometheus empty-label semantics](https://prometheus.io/docs/concepts/data_model/).
An absent primary family stays unknown; PgBouncer pool labels still require a
nonempty value.

Missing Postgres-state warnings include one `postgresStateSeries` entry per
successfully parsed scrape, in collection order. Each entry counts series for
the configured branch, split into primary, replica, and missing or unrecognized
roles. Zero branch series distinguishes provider omission from unusable primary
provenance. These diagnostics contain no label values or raw metrics, add no
provider calls, and do not change paging or persisted samples.

When `planetscale_pgbouncer_current_connections` is missing, the existing failed
collection warning also includes `pgbouncerCurrentConnectionSeries`: one entry
per successfully parsed scrape in collection order, at most two entries. Each
entry contains only `branch`, `primary`, `replica`, `unrecognizedRole`, and
`primaryMissingPod` series counts. Counts use the already parsed points for the
configured branch; `primaryMissingPod` counts primary series with a missing or
empty pod label, which makes the per-pod sum unavailable. Zero branch series
means no matching series, whether the family is absent or appears only on other
branches; these counts do not establish a provider cause. No label values,
identifiers, or metric payloads are included. The diagnostic adds no requests,
logs, or storage and does not change null values, retries, conditions, or paging.

Discovery selects exactly one target by organization, database name, and branch
name. The configured branch ID then filters the selected Prometheus payload's
metric series. Both selectors are required because one organization can have
several production branches with the same branch name while discovery does not
publish branch IDs.

Port 5432 retains the direct migration-admission interpretation because
production application traffic is required to use transaction-mode PgBouncer
on 6432 and the direct endpoint is migration-only. Port 6432 is reported as the
broader pooled application connection-error condition. The provider metric has
no reason label, so the page cannot identify a specific pooled rejection cause.

Each metric family is normalized independently. When a documented family is
absent, the sample keeps that family unknown instead of substituting zero, still
evaluates every available signal, and records the canonical missing metric names
without retaining labels or raw scrape data. Unsafe available signals therefore
still open an incident immediately. A collection that fails before producing a
usable observation, including a scrape with every required family absent,
receives one bounded retry after one second; only an exhausted two-attempt
collection counts as a failed check. A usable partial observation with unsafe
available evidence remains single-pass so paging is not delayed. Otherwise the
monitor makes one bounded confirmation scrape after one second. A complete
confirmation replaces the partial observation, while an unsafe confirmation is
returned immediately. If the confirmation stays incomplete or fails, the
original omission remains truthful. The monitor retains every successfully
parsed observation even when it contains no usable required family and its retry
fails before parsing; `unavailable` is reserved for checks that produced no
parsed observation. The connection-error family tracks both supported ports,
keyed by port and region so their series cannot collide. Any observed supported
port makes the family available. An absent port is diagnostic sparse label
cardinality, not a collection failure. Parsed counter observations are evaluated
in scrape order against a run-local baseline before persistence. A new or reset
series from the first partial is initialized before confirmation, an increment
between scrapes still pages, and a series omitted by the selected final snapshot
remains available to the next check. PlanetScale's
[documented example Prometheus scrape configuration](https://planetscale.com/docs/postgres/monitoring/prometheus-postgres)
uses 30 seconds, but that is not a provider freshness guarantee and does not
justify another provider call. The monitor evaluates every available
confirmation signal. When the original observation is missing only the whole
connection-error family, a safe incomplete confirmation may still compose
recovered supported-port counters with the original complete gauge evidence, so
a port first seen there advances its baseline. Each observed port advances only
its own usable baseline; an omitted port retains its prior baseline, and new or
reset region series are suppressed independently. Absence never becomes zero
and an old counter delta is never replayed. Persistent missing families still
open the fallback monitoring incident after six consecutive checks. This keeps
the existing maximum of two observations and four provider requests; even two
sequential ten-second fetch timeouts per observation plus the one-second wait
remain below the two-minute run lease.
The newest persisted sample also bounds completed scheduled work: repeated or
older scheduled timestamps skip collection and admission, and only resume pending
message delivery using the latest observation and existing hourly fence. Replays
therefore cannot advance the failure counter or replace stored sample evidence.
An inherited counter below six is capped by the contiguous failed suffix of the
newest five samples, stopping at a healthy sample. This repairs old-writer replay
counts when the next sample commits. Counts already at or above six retain their
one-shot outage semantics.
Structured failure warnings retain the parsed-observation count and exact
per-port omission counts without raw scrape content. An acknowledged
telemetry-only page is
one-shot for one unresolved operator-notification window.
Crossing the six-failure threshold records one bounded alert obligation in the
existing incident row. The first six-check window counts incomplete versus
unavailable observations, unions only canonical missing families, and sums
parsed observations plus exact 5432/6432 omission counts from checks where the
whole family was absent.
It identifies the threshold time as the window end. A bounded per-sample evidence value preserves
that provenance across restart. Structured warnings can retain a sparse-port
omission during another collection failure, but durable evidence clears that
diagnostic count unless the canonical connection-error family is missing. This
preserves the legacy reader correlation invariant across rollback. Legacy
evidence, including a single-port monitoring obligation, remains readable. Any
window containing legacy evidence reports unavailable port detail
rather than presenting a partial ratio as exact. An older
pending page or connection-error priority retains the obligation while telemetry
remains incomplete. A complete check clears an obligation that has not entered
a pending message, so a recovered gap cannot generate a delayed page when the
hourly fence opens. A pending telemetry-bearing body and its idempotency key
remain immutable across recovery because delivery may already have occurred.
The obligation does not occupy a closed provider fence.
At the same time, until an incident admits its first page, concrete evidence
that appears on the threshold or a later sample, including either
connection-error category, persists in one combined immutable body. The exact
pressure and truthful telemetry facts therefore share the next eligible attempt
and one acknowledgment cycle. For acknowledged-incident recurrence, the next
eligible sample supplies any still-current unsafe evidence while historical
telemetry keeps its own observation time. Acknowledgment clears an admitted
telemetry obligation; a later complete sample then closes and rearms the incident.
Unadmitted recovered telemetry is withdrawn and rearmed without notification. After acknowledgment, incomplete samples remain
queryable but cannot repeat telemetry copy inside concrete-pressure pages
unless a later rearmed threshold creates a new obligation. When a
connection-error condition takes admission priority after an earlier page, any
currently owed telemetry travels in that same immutable body while replayable
gauges remain excluded; pure deferred evidence keeps the latest stored check
time among its included categories, an aggregate containing a new current delta
uses the current check, and telemetry keeps its own condition-local observation
time. Concrete unsafe conditions retain an hourly recurrence. The object writes
Linq provider-attempt admission before egress, never attempts more than once per
hour across all incidents, and reuses the
exact body plus idempotency key after an ambiguous send. Concrete-pressure
bodies select deterministically by persisted incident and alert identity from
one hundred reviewed, observation-scoped openings. Those openings say only
that the recorded check met alert criteria; condition-specific and current-
state claims come from evidence that proves them. Retries therefore keep a
truthful body after recovery, while consecutive pages avoid broadcast-shaped
repetition without padding or filler. Telemetry-only pages remain evidence-led
and one-shot for each unresolved monitoring
window. The one-hundred-entry size is a bounded operator deliverability
requirement, not a guarantee about carrier or platform filtering: at the hourly
cap, one incident traverses one hundred reviewed leads before repeating one.
The bank stays literal reviewed data rather than generated prose or another
runtime dependency. The alert-state and sample-evidence columns are added
idempotently without advancing the schema version, so the previously deployed
Worker can ignore them during a rollback. The physical sample columns retain
their legacy `direct_connection_error_*` names, while current code stores the
generalized two-port baseline and aggregate delta in them. Category-specific
pooled-defer state uses additive columns. If the prior Worker acknowledges a
telemetry pending body, current code recognizes its cleared key/body plus
retained marker and prevents duplicate re-admission after re-upgrade. The
message reports actual collection time rather than the scheduled Cron slot and
describes partial or unavailable telemetry without claiming database pressure.
Before each message POST it requires the configured direct
[Linq chat health](https://docs.linqapp.com/guides/chats/chat-health/) and its
current [line reputation](https://docs.linqapp.com/guides/phone-numbers/phone-reputation/)
to be `HEALTHY`. It derives that chat's sole external phone recipient in memory,
never persists or logs it, and requires the two resolved recipients to differ
before the secondary operation can enter Linq. If primary identity cannot be
resolved, neither operation posts; if only the secondary is unavailable, the
healthy primary can still post. If the primary identity is known but its chat
or line health is unsafe or indeterminate, a healthy distinct secondary can
still post. A duplicate resolved recipient allows the primary operation only
and leaves the alert pending. Each healthy destination is sent into its
configured chat, so the page leaves from the line preflight checked.
Unhealthy or indeterminate delivery health suppresses that destination's POST
and leaves the alert pending for the next paced attempt. This path does not
share state or fallback behavior with the Resend-only hosted reply-latency
monitor.

Defaulted worker vars:

- `HOSTED_EXECUTION_MAX_EVENT_ATTEMPTS=3`
- `HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS=600000` (also the shared code default)
  for the foreground runtime quiet window and conversation warmth. Background-only
  assistant work checkpoints when settled and reaches the existing cleanup path
  without this additional wait. Container warmth ends
  ten minutes after the latest accepted inbound message's original server receipt,
  never ten minutes after invocation completion. Active work remains protected.
- `HOSTED_EXECUTION_RUNNER_LIFECYCLE_REEVALUATION_MS=60000` (also the code
  default) for recovery checks while work or uncertain health prevents cleanup
- `HOSTED_EXECUTION_RETRY_DELAY_MS=30000`
- `HOSTED_EXECUTION_RUNNER_COMMIT_TIMEOUT_MS=45000` (must exceed the web-control timeout by at least 5 seconds)
- `HOSTED_EXECUTION_WEB_CONTROL_TIMEOUT_MS=30000`
- `HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT=production`

RunnerContainer uses one persisted Containers SDK `onActivityExpired` schedule
for the absolute receipt deadline, rounded up to SDK whole-second precision.
Generic RPCs and their settlement may renew the SDK activity timeout, but cannot
move this schedule or the message watermark. Active invocations and uncertain
health/stop outcomes retain the existing work fences and a pre-armed recovery
check, not another conversation lease. Completion checks stop a drained expired
or background-only child without an additional ten-minute grace period. A due
or future published wake does not retain an idle shell; the existing durable
orchestrator can start it cold. DO reactivation uses the persisted SDK task and
live child health; a replacement process starts with no conversation watermark.
See DEPLOY.md for the bounded Worker/container compatibility order.

Temporal decides when durable work is due by reading web-owned reconciliation
facts. Postgres owns runtime admission and resource cleanup; there is no per-user
coordination Durable Object or alarm.
RunnerContainer reuses the Containers SDK's own scheduling/alarm owner solely
for safe idle-container cleanup, not mailbox or checkpoint scheduling.
Activity expiry rearms that schedule and yields to a registered invocation before
taking the lifecycle lock. The invocation holds that lock until its response
settles; waiting behind it would strand the current SDK alarm instead of letting
the next alarm run. Destructive cleanup still takes the lock and rechecks the
interaction generation after external ownership reads. This removes an
application-owned alarm stall, not the platform's ability to reset a controller.

Optional execution vars and secrets:

- `HOSTED_WEB_CALLBACK_SIGNING_KEY_ID` for callback key rotation metadata on the required signed hosted-web path
- `HOSTED_EXECUTION_ALLOWED_RUNNER_SECRET_KEYS` and `HOSTED_EXECUTION_RUNNER_ENV_PROFILES` for execution-time secret forwarding
- `HOSTED_ASSISTANT_PROVIDER=openai` for Codex hosted assistant execution through the Worker egress intercept. The standard deploy preflight requires Worker-owned `OPENAI_API_KEY`; hosted Codex receives only an SDK placeholder, never the real OpenAI key. Host Codex bridge/proxy env is not accepted
- `HOSTED_R2_PRESIGN_ENDPOINT` can override the default account-scoped R2 S3 endpoint for direct snapshot URL generation. Production deploys must leave it as the account-scoped R2 HTTPS origin. Hosted-local dev, worker-only, and E2E profiles start a MinIO sidecar and inject local S3-compatible endpoints behind the local-only `HOSTED_R2_PRESIGN_ALLOW_LOCAL_ENDPOINT=1` guard; those local endpoint flags are not deploy vars.
- `HOSTED_AI_USAGE_REPORTING_SECRET` is an optional Worker-owned platform
  secret. It must not be forwarded into the hosted runtime env; usage
  attribution is added at the Worker/web-control boundary when configured.
- `HOSTED_EMAIL_DOMAIN`, `HOSTED_EMAIL_LOCAL_PART`, optional `HOSTED_EMAIL_FROM_ADDRESS`, `HOSTED_EMAIL_DEFAULT_SUBJECT`, and `HOSTED_EMAIL_SIGNING_SECRET` for hosted email routing
- opt-in runtime integrations such as `LINQ_*`, `TELEGRAM_*`, and `MAPBOX_ACCESS_TOKEN`; provider credentials for intercepted integrations stay Worker-owned and are represented in the hosted runtime by sentinel placeholders, while native parser binaries are image-owned by the runner container and rebound from the image instead of being serialized through Worker runtime envelopes; hosted audio transcription has no in-image model and runs through the Worker-owned `AI` binding behind the fixed `murph-transcribe.worker` egress host

When hosted email sender identity is configured, deploy automation renders an environment-specific native `HOSTED_EMAIL` send binding and constrains it with `allowed_sender_addresses` so outbound sender selection remains config-owned.

The runtime always includes the minimal `assistant` env profile. Deploy automation layers `hosted-email`, `linq`, `mapbox`, and `telegram` on top by default. Cloudflare owns the configured profile string, runner-secret allowlisting, native parser toolchain binding inside the container image, and container transport rewrites such as local loopback host adaptation. The profile key sets and canonical hosted runtime launch spec are built by `@murphai/assistant-runtime`, so local and Cloudflare execution pass the same semantic runtime manifest shape. Hosted device-sync runtime config is derived into `runtime.resolvedConfig`, so it stays outside the runtime-env profile surface.

Cloudflare keeps only the wake-payload decryption lane plus the worker-owned callback-signing key. Broad web-private-field encryption stays in `apps/web`, and the hosted runtime reaches the web control plane through the worker proxy instead of holding callback-signing material directly.

## CLI access for operational reads

Cloudflare's `cf` CLI is Murph's default for direct Cloudflare API operations,
including diagnostics, resource inspection, and explicitly authorized management.
Start command discovery with `cf cli search`, then inspect the selected command's
`--help` and `cf schema` before execution. Search queries must describe only the
action and resource type: omit account/resource identifiers, domains, names,
and private incident details. Search results are suggestions, not authorization;
choose read-only operations for diagnostic tasks.

Install the reviewed open-beta version separately from workspace dependencies:

```sh
npm install --global cf@1.0.0-beta.5
cf --version
cf cli search "look at messages stuck in my queue"
cf cli search "query historical worker observability logs"
cf observability telemetry query --help
cf schema observability telemetry query
```

Use the JSON output to select only the fields needed for the task. Check existing
authentication privately with `cf auth whoami`; use `cf auth login` when needed.
Keep the version pinned in any future automation and reverify commands when
upgrading. The earlier `cf@0.11.0` preview predates this search-first release.
See [Cloudflare's launch and migration guidance](https://blog.cloudflare.com/cloudflare-cf-cli-launch/)
and [the official CLI repository](https://github.com/cloudflare/cf).

### Existing Wrangler workflow exceptions

Use `cf` for new direct operations. Existing package scripts and the hosted-local
harness still use pinned Wrangler for Worker/Containers development, secret
provisioning, deployment status, and the staged deployment contract in
[DEPLOY.md](./DEPLOY.md). Continue invoking those repository entrypoints until
their migration is tested; do not alias `wrangler` to `cf`, mechanically rename
commands/config files, or bypass version-upload, native rollout, and smoke gates
with a bare `cf deploy`.

`cf migrate apps/cloudflare/wrangler.jsonc --dry-run --no-install` provides a
non-writing migration preview. With the reviewed beta, its Wrangler-bundler path
requires Wrangler 4.100.0 or newer for `wrangler/experimental-config`. The
workspace pin satisfies that requirement. A full migration must prove generated
config and binding parity, then validate the hosted-local and private Murph
Cloud deployment flows. Cloudflare supports Wrangler delegation
for existing esbuild builds during the beta. This CLI preference does not claim
that those workflows have already migrated.

### Historical logs and authentication

For operator-authorized historical-log reads, use scoped OAuth authentication:

```sh
cf auth login --scopes account:read user:read workers_observability:read workers_observability:write workers_observability_telemetry:write
```

Approve the requested optional scopes in Cloudflare's consent dialog. A successful
Wrangler login or live tail does not prove historical-query access: the
[telemetry query API](https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/)
requires Observability permissions. Verify access with an actual bounded query;
report HTTP 403 as an access gap rather than repeating the same Wrangler login.
The permission's write label does not authorize production mutations.

Resolve the intended account through `cf accounts list` and set
`CLOUDFLARE_ACCOUNT_ID` for the query process. Use
`cf observability telemetry query --body '<query-json>'` with a temporary
`queryId`, explicit millisecond `timeframe.from` and `timeframe.to`, a small
`limit`, and appropriate dataset/service filters. Set `dry: true` to execute
without persisting query results; `--dry-run` only validates the command and does
not establish access. Workers and Containers use distinct datasets, so a Worker
service filter alone may omit container shutdown logs. Narrow each query to the
relevant runtime and time window, and paginate or refine filters when the limit
is reached before claiming complete coverage.

Capture responses privately and project only the required timestamps, event
labels, timings, bounded counts, and outcome codes. Never print tokens or put
them in command arguments, copy production secrets locally, or commit raw logs,
account/member identifiers, or incident row contents. Existing authorization and
private deployment boundaries still apply.

## Private Operational Telemetry

Existing internal-request failure and authority-rejection warnings include
`workspaceAttemptId` from the canonical lease already read to fence that request.
The value is captured before fetch and cannot follow a later lease change. Join
it to the exact invocation's checkpoint/completion and work-mode records; it does
not establish a failure's cause. Supplied workspace-snapshot fences, supplied
POST latency-trace fences, and trusted internal fetches omit correlation because
they do not read the current lease. Missing or rejected lease reads still fail
before the existing request logs. No supplied header is used for diagnostics,
and this adds no lease read, I/O, retry, or success-path logging. Shipping this
runtime change requires rebuilding and deploying the runner image.

The existing container request-exit warning retains `exitReason` and adds
`requestKind` from the finite method/route owner (`unknown` for an unmatched or
unclassified request), plus `workspaceAttemptId` from this request's successfully
parsed workspace-invocation job. `workspaceAttemptId: false` explicitly means no
parsed job attempt is available, including other request kinds; unlike `null`,
it survives structured-log sanitization without inventing an attempt ID. These
fields never borrow a concurrent invocation's identity or include raw request
paths, queries, headers or bodies. They are observations only: `response.closed`
does not prove accepted work was aborted; invocation lifetime retains its
separate explicit-abort owner. This change requires rebuilding and deploying the
runner image, which bundles `container-entrypoint.ts`; a Worker-only deployment
cannot ship it.

For `usage_settlement_pending` only, the existing `Hosted runner provider egress
completed.` warning includes `runtimeAttemptId` when its already-read native
ContainerProxy authority supplies a write fence. Caller headers never supply
this join. The existing 503 response with `retry-after: 1` returns without an
upstream request; associated tracing lacks the attempt, and the separate typing-start
correlation below does not cover this rejection. The extension adds at most one
scalar under the structured logger's existing sanitization and size bounds, with
distinct values limited to native attempts represented in these warnings. It
adds no event, I/O or wait; other diagnostics retain their existing details.
This observes the rejected attempt. It does not repair settlement failures or
establish their cause or recovery.

Linq typing-start fetches mint one random UUID in
`x-hosted-runtime-fetch-correlation-id`. The runtime records
`providerRuntimeStartedAtEpochMs`, `providerRuntimeResumedAtEpochMs` and monotonic
`providerRuntimeRoundTripMs` under `providerFetchCorrelationId`. The Worker adds
the same ID, native-authorized `runtimeAttemptId` and
`providerWorkerStartedAtEpochMs` to its existing total, authorization and upstream
duration record. Subtracting Worker elapsed time from runtime elapsed time shows
time outside Worker processing; it does not distinguish outbound proxy queueing,
network transit or a delayed runtime continuation. Epoch clocks can differ across
hosts and cannot independently prove an event-loop stall.

Mailbox port fetches use the same private header with `mailboxFetchCorrelationId`.
The Worker attaches the authorized attempt to existing mailbox timing fields.
The runtime records fetch start, response JSON decoded and validated import-ready
epoch markers, plus monotonic fetch/decode, parse and total milliseconds. One
logical fetch ID spans existing read retries and can join multiple Worker records;
its total includes retry waits. A failed/canceled fetch records false
`mailboxRuntimeImportReady` and unset markers for unfinished phases (null in the
emitter input; omitted by structured-log sanitization). Import-ready
means the port can return validated items, not that the runtime has imported or
staged them; compare the subsequent mailbox milestones separately.

These IDs are diagnostic only. The Worker accepts UUID-v4 shape only and strips
the header before provider or Web forwarding; request bodies, recipients and
credentials are excluded. Old runtimes omit the header, and old Workers ignore
it for behavior. Roll out the Worker before the runtime image so newly emitted
headers are stripped at egress; complete joins require both new revisions.
Use ordinary authorized traffic to verify correlation after rollout. Missing
historical IDs cannot be reconstructed or treated as zero latency.

Container stdout, including the runtime-side records above, is not queryable from
Workers Observability. Each invocation therefore also copies transport scalars for
its first-started Linq typing start and the first attempt of its first-started
conversation-lane mailbox fetch onto its existing `runtime.invocation_finished`
runtime-log entry (no additional request). The claim is taken when the request
starts, so an overlapping later request that settles first never replaces it, and
only the claimed request is observed. The snapshot-fetch observer supplies `firstTypingFetch*` and
`firstMailboxFetch*` fields: start epoch, duration, response status, new
connection count, pooled-socket reuse, DNS/TCP/TLS setup, request-sent time,
response wait after sending, headers-to-resolution delay, process event-loop
active/idle time, process CPU user/system time and last observed stage. The CPU
values are the observer's existing `process.cpuUsage` deltas over the same fetch.
They count every process thread and can exceed wall time. They only narrow
CPU-cost hypotheses for the observed fetch window: they cannot cleanly decompose
event-loop wait, do not attribute a main-thread cause, and say nothing about time
before the fetch starts. Connection setup and
headers-to-resolution delay are runtime-local monotonic spans. Response wait still
combines both transit directions and Worker or upstream work; join it with the
Worker record by attempt. Later typing starts and mailbox fetches in a long warm
invocation are not recorded. A failed or unobserved phase is null, and a claimed
request that never settles leaves its fields absent. These fields are
diagnostic only and add no ordering, retry or authority behavior.

Each conversation-lane mailbox read also reports its own first attempt as
`passMailboxFetch*` scalars on the existing `mailbox.imported` row of the import
pass that consumed it. The pass is fed by either the wake prefetch or the pass's
own read, including a refetch after a failed prefetch. The scalars use the same
observer and fields, plus `passMailboxFetchAttemptCount` for that logical read.
When a retry delivered the data, the timing still describes the first, failed
attempt, and the count is greater than one. The invocation-first claim reuses the
same observation, so no request is observed twice. System-only reads carry no pass
timing.

Successful warm ensure-processing requests omit the detached processing summary
only when they complete within one second. Slower successes retain the existing
native wake entry, dispatch, response, and handler timing fields, so platform
dispatch delay can be distinguished from work inside the runner. Logging remains
detached and cannot extend the command budget or change admission.
The same summary carries `runtimeProcessingLastObservedFailedOperation` when an
awaited processing step rejects. Its value comes only from source-owned operation
names. It is the last rejection observed before the summary snapshot, including
recovered failures; it does not identify root cause or necessarily the exception
that escaped parallel work. Late sibling failures cannot change the captured
scalar. No error text or additional log request is added.

OpenAI Responses upgrades return the upstream `Response` and unaccepted
`webSocket` unchanged. Cloudflare forwards the connection; native Codex owns
continuation, idle reuse, and reconnect/fallback. The Worker owns handshake
runtime authorization and API-key injection, with no frame relay or socket
registry. HTTP response diagnostics remain as Worker structured logs, and native
Codex transport diagnostics remain.

An opaque socket is admitted only after the existing image-access callback
allows the runtime member. Otherwise HTTP 426 activates native Codex HTTPS
fallback, preserving ordinary text and per-request image authorization. Image
eligibility is a handshake admission decision for the lifetime of that socket;
subscription changes take effect on its next connection. Existing runtime
termination and consent-withdrawal container destruction remain the revocation
owners. No per-frame authority lookup or immediate subscription-revocation
promise is made. Codex-native memory remains disabled in hosted configuration;
its unused egress accounting and relay diagnostics have been removed.

`codex-websocket-passthrough.test.ts` runs the pinned binary through a real local
workerd fetch boundary across a 35-second idle gap, then exercises explicit
close recovery and HTTP 426 fallback. The Workers test proves exact upgrade
identity, bidirectional traffic, and denied/revoked admission. This local proof
does not reproduce the managed Containers outbound proxy or establish
production latency. After rollout, compare native `transport-fallback` /
`websocket-read` events and first-provider-receipt latency, and verify that the
removed relay no longer creates Worker invocation failures.

Postgres processing logs the failed operation, elapsed time, remaining command
budget and timeout classification. Command-budget and execution transport
timeouts return the existing three-second retry response without retiring or
releasing an uncertain runtime owner. Startup and health-fetch transport failures
retain their associated AbortSignal reason after cancellation, even when the
Containers SDK substitutes a plain Error. Non-cancelled failures, fatal health
validation, and cleanup settlement keep their existing behavior.

Readiness also carries the
existing health response's active-job count: a busy runner returns the existing
cleanup-unsettled retry result and cannot seed the short-lived readiness cache.
This preserves the completion-receipt/shutdown fence without issuing another
health probe. The existing container-ready event includes a content-free
`runnerBusy` flag for that distinction.

Snapshot commands and replica admission preserve the finite
`HOSTED_RUNTIME_OWNER_STALE` and `HOSTED_RUNTIME_RESOURCE_RETIRED` reasons as
HTTP 409 responses; neither authorizes a write or bypasses upload cleanup.
Snapshot handlers await completion inside the outbound error boundary so rejected
commands return structured errors. Unknown rejection codes remain failures, and
non-conflict error response bodies are canceled without being retained.

For managed snapshot presign failures, the existing `Hosted runner outbound
request failed.` event may also carry `details.snapshotPresignFailureStage` and
`details.runtimeAttemptId`. Correlation comes from the already-read session only
after session, owner and namespace validation; supplied authority headers never
supply the logged identity. Both fields use the existing structured-log sanitizer.
The stage identifies the failed Worker boundary:

| Stage | Boundary |
| --- | --- |
| `prepare` | Bucket resolution, multipart capability or input validation. |
| `allocation` | Allocate a multipart upload. |
| `admission` | Admit the allocation, parse the response or reject an absent receipt. |
| `receipt_validation` | Check the returned receipt's byte and owner identity. |
| `unused_allocation_abort` | Abort the unused allocation when admission returns an existing receipt. |
| `terminal_receipt` | Reject a receipt that is already terminal. |
| `signing` | Read signing configuration and sign the admitted part URL. |

These optional fields are diagnostic only: they neither establish a provider
cause nor prove cleanup or settlement. A secondary cleanup failure retains the
original failed boundary. The existing error identity, response, cleanup and call
counts remain unchanged; known resource-rejection 409s and failures before the
validated managed path retain their existing diagnostics. No success event or
additional failure event is added. This Worker observation supplements the
runtime's `snapshotUploadFailurePhase` without depending on runtime completion.
Older readers can ignore the fields; absent fields mean unattributed or older
evidence, never success or a particular failure stage.

After an authorized rollout, query natural traffic in `cloudflare-workers` with
`dry: true`, a fixed UTC end `T`, `timeframe.from = T - 12 hours`,
`timeframe.to = T`, and `limit = 200`. Filter `$metadata.service = murph-hosted`,
`$metadata.message = Hosted runner outbound request failed.`, and
`details.operation = workspace_snapshot_presign_put`. Return only counts grouped
by `details.snapshotPresignFailureStage` and `details.errorCode`, distinct
correlated-attempt counts, and a separate missing-context count; keep raw attempt
IDs private. If the limit is reached, narrow the interval before claiming complete
coverage. Do not induce failures. Missing events remain missing evidence under
the existing log sampling and retention policy.

Existing hosted fetch-failure logs may include `fetchNetworkErrorCode`: the first
exact allowlisted code (`ECONNREFUSED`, `ECONNRESET`, `ENOTFOUND`, `EPIPE`,
`ETIMEDOUT`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`,
`UND_ERR_BODY_TIMEOUT`) in at most four cause-chain objects, including the direct
fetch error. Capture reads only own `code`/`cause` data properties, stops on cycles
or unsafe inspection, and revalidates the optional wrapper field before safe
metadata projection; unavailable or unapproved values are omitted, not inferred.
It adds no error text, stack, endpoint, socket, header, or payload data and changes
no classification, abort, retry, authority, persistence, request, or event count.
Existing Workers log volume, sampling, and retention settings remain unchanged;
see the documented [maximum seven-day Workers Logs retention](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits).
After a separately gated rollout, observe existing
aggregates for 24 hours for known socket/DNS/connection/timeout codes versus
unavailable; do not induce production failures or replay. Retain the field only
while it has diagnostic value under that policy.

### Internal OIDC rejections

A Worker route that rejects Web's Vercel OIDC credential logs
`reason = vercel-oidc-verification-failed` with `verificationFailure`: jose's
stable error code, plus the failed claim for claim checks (for example
`ERR_JWT_EXPIRED:exp`), or `missing_token`. A signed token that failed a claim
check also logs `issuedSecondsAgo`, which separates a stale credential from
clock skew. The token, its claims and the error message are never logged. The
401 response is unchanged.

`ERR_JWKS_TIMEOUT` means the Worker could not download Vercel's signing keys in
time. Each Worker instance keeps the keys it downloaded for 24 hours, and
fetches again early only when a token names a key it does not have, so only a
fresh instance's first download can hit this.

### Web-control preflight rejections

Ordinary runtime callers select a branded route descriptor from the same
registry that derives the proxy allowlist. If runtime validation nevertheless
detects a descriptor/policy mismatch, it writes one warning through the
existing durable runtime-log port before any request reaches the rejected
target. Filter `hosted_runtime_log` for
`event_code = runner.web_control_preflight_rejected` and
`error_code = HOSTED_WEB_CONTROL_ROUTE_NOT_ALLOWLISTED`. The warning contains
only the HTTP method, transport mode, policy-derived operation, and
`reason = not_allowlisted`. It never copies the route, query, payload,
description, response, member id, or credentials into the log request.

When the rejected call belongs to retained system-mailbox work, the same typed
error follows its existing retry path, where the runtime-log warning retains
`error_code = HOSTED_WEB_CONTROL_ROUTE_NOT_ALLOWLISTED`. This classification
does not change retry, wake, delivery, or canonical-state behavior. A runtime-log
write failure cannot replace or suppress the original fail-closed error. Use
the aggregate queries in
[`docs/hosted-runtime-log-database.md`](../../docs/hosted-runtime-log-database.md)
to detect affected runtimes and their later mailbox outcomes without returning
subject keys or raw JSON.

The `HOSTED_STANDBY_ANALYTICS` Analytics Engine binding records one
identifier-free data point per standby coordinator claim answer, finished
slot preparation or accepted loss report in `murph_hosted_standby_inventory`.
`index1` and `blob2` are the event (`claim`, `prepare` or `loss`), `blob1` is the schema
`murph.hosted-standby-inventory.v1`, `double1` is the event count, `double2` and
`double3` are the ready and provisioning inventory, `double4` is the configured
target, and `double5` is the duration in milliseconds. A claim's `blob3` is its
outcome (`claimed`, `no_ready_slot`, `replayed`, `disabled`, `stale_release` or
`deadline_expired`) and its inventory is read before selection, so a claimed
point with target two and one ready slot shows overlapping demand, and
`no_ready_slot` shows a foreground cold fallback. A preparation's `blob3` is
`refill`, `resume` or `reproof`, `blob4` is `ready` or `failed`, and its
inventory is read after the result. A loss has `blob3 = stopped`, empty `blob4`,
zero duration and inventory after draining. Query daily claims, losses and
preparation latency with [`scripts/standby-inventory.sql`](scripts/standby-inventory.sql).

For the primary production control database, run the identifier-free cold-start
report through the read-only helper:

```sh
murph-prod-psql-ro -f apps/cloudflare/scripts/cold-start-latency-report.sql
```

Pass `-v window_hours=6` (or another integer) before `-f` to change the UTC
window.

For warm direct wakes, generic orchestration leaves can describe a competing
Temporal request. Use the direct response durations and correlate the Worker
completion log by orchestration attempt. Its request-local
`workerFetchStartedAtEpochMs`, auth timestamps and route receipt distinguish
fetch-handler routing from the preceding platform interval. `workerFetchIsFirstRequest`
means the first default-fetch invocation through that handler instance; it does
not measure isolate startup time or prove that the platform delay was a cold start.

Web owner and checkpoint callbacks emit `Hosted runtime callback timing.` for
first calls, failures, or handler/signed-arrival durations of at least 250 ms.
Authentication and work use a local monotonic clock. Signed-request age is read
only after verification and includes transport, startup and cross-host clock
skew. Owner logs include bounded database/pool samples; checkpoint publication
owns its separate database and pool timing log at the same 250 ms threshold.
Pool acquisition overlaps query/transaction timing; these numbers are not additive.
These records contain no request body, URL, member ID or credential. Provider
egress logs already split authority validation from upstream provider duration.

The report deduplicates causal rows by runtime attempt and returns
Temporal-activity-to-runner-job time by exact recovery versus Temporal-only
attempt. Current Temporal-owned launches remain Temporal-only when a direct wake
overlaps, while pre-deploy rows with legacy direct markers are labeled
`legacy_unclassified` instead of being guessed. Rows without either the
launch-owned direct id or the explicit Temporal-owner marker are omitted: an
activity can start before runner acceptance yet reach the runtime later as an
active wake, so timestamp order is not launch evidence. The cohort is resolved
before attempt-level deduplication, so mailbox-local marker differences cannot
discard a coherent multi-item invocation. Temporal activities that begin after
runner acceptance are active wakes, not startup candidates, and are removed
before ambiguity is assessed. Conflicting launch-owner evidence also fails
closed. The report returns no member, mailbox, trace, or attempt identifiers.
Direct cold starts are itemised by the Worker step leaves described in
[`hosted-runtime-protocol.md`](../../agent-docs/references/hosted-runtime-protocol.md).

Admission is read once before each fresh or replacement runtime session. Active
wakes reuse the existing write fence and make no health-data admission callback.
Explicit withdrawal still serializes behind ensures, clears the fence, and stops
the exact runner before acknowledgement. Retired member-specific hint requests
perform no admission or allocation work.

Fresh starts overlap workspace metadata and runtime crypto reads with slot
allocation after admission. The reads use the original command budget and stay
local to that invocation; unused failures are observed if allocation returns a
retry. Fenced preparation rechecks the budget and member ownership before
binding workspace facts. It also overlaps immutable slot-binding verification
with runner-secret and snapshot-restore preparation. Launch still requires the
exact active write fence, verified member binding, usage admission and container
readiness. Warm active-runtime wakes do not start these fresh preparation reads.
Fresh allocation and retained-slot resolution carry their verified immutable
binding result into that same request's fenced preparation, avoiding a second
binding RPC. The receipt is
validated against the selected slot, member, claim format, region and release;
it is neither persisted nor sent to the container. Direct preparation without a
receipt still reads binding evidence, and the container still checks its live
bound member at launch. Exact bind-response recovery can reuse its verified result.
Retirement validates the exact target inside the slot owner and acknowledges only
after destruction and durable identity scrubbing; callers do not reread the binding
after that acknowledgement. Ambiguous failed binding still requires recovery evidence.
The individual read timings overlap allocation and each other; they are not
additive slices of `runtimeInvocationPreparationElapsedMs`, which measures the
remaining fenced preparation call.

## Runner Container Lifecycle

Native `destroy()` completion is the destruction receipt. Cleanup keeps its
existing timeout and exact-generation checks, but does not poll cached SDK status
or wait for a later `onStop` hook after that promise resolves. A native
`running === false` observation lets retained-slot reconciliation retire an
already-stopped target without another status read or destruction request.
The immutable slot still enters retirement before cleanup and is scrubbed only
after stop proof; ambiguous or failed cleanup keeps the existing target pinned.

The SDK can deliver `onStop` after native destruction has cleared the current
generation. Keep the destroy request for that diagnostic callback only, clearing
it when consumed or a new start is observed. Exit 137 from `activity-expired` or
`invoke-completed` cleanup with no active invocation logs at info; other nonzero
stops remain warnings. Idle cleanup verifies drained child health and canonical
ownership before `destroy()` sends SIGKILL; it does not rely on SIGTERM to save
work after the invocation has returned.

The native Cloudflare container is a warm per-user shell. Startup readiness is
allowed up to 15 wall-clock seconds, including lifecycle-lock queue time. Once
readiness-triggered cleanup starts, one absolute five-second cleanup deadline covers both
the pre-destroy state read and destroy settlement, with a distinct one-second
caller guard margin. The command budget begins at runtime-control authorization,
before route parsing, Durable Object dispatch, consent serialization, and
health-data admission. A settled readiness
failure compare-clears its fresh write fence. An
unsettled cleanup result or outer-guard timeout preserves that fence because
the container lifecycle RPC may still be completing; normal startup-grace
convergence, not a second state owner, performs recovery. For shorter commands,
readiness gets the smaller of 15 seconds and remaining budget minus the
one-second guard. Cleanup is not subtracted before readiness; if it cannot fit
after a failure, the guard preserves the fence. Deploy Web's backward-compatible
bounded client first, then this Worker result boundary. Successful workspace
invocations keep the same Durable Object write fence while the runtime waits
through the quiet window derived from `HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS`.
Coalesced foreground input
may preempt that wait. While dirty, the exact assistant wake projected by the
current foreground phase may run once when due before the floor without
publishing a snapshot; inherited or committed wakes and durability barriers
remain checkpoint-first. If state remains dirty, the direct invocation
checkpoints with reason `idle_shutdown` at the deadline, when an observed
consented-member Ask is deferred by admission, or during shutdown before
returning success. A restored due wake in a clean workspace runs ordinarily.
Before a direct user-action provider turn, a session absent from the restored
published snapshot receives that same full `idle_shutdown` checkpoint while the
foreground watcher and detached work are quiescent. This includes a session
created earlier in the live invocation by deterministic welcome output; a
session already restored from the published snapshot adds no extra checkpoint.
Foreground conversation staging also aborts runner-owned background maintenance,
including an in-flight provider-cleanup request, without aborting the foreground
invocation itself.
After a successful hosted invocation, the container process returns the outer
result and then sends the exact result, attempt, and generation through the
existing internal completion route. When the Postgres owner wins the exact durable
write-fence compare-and-swap, it best-effort notifies the exact existing
`RunnerContainer` lifecycle owner with attempt, generation, and user identity
only. `RunnerContainer` matches that notification to its in-memory successful
result in either arrival order and then runs the same lifecycle decision used by
`sleepAfter` expiry. That decision remains fenced by the lifecycle lock and the
single interaction generation captured when that invocation enters the
container. A later interaction, active invocation, active child work, or
uncertain health/stop result defers cleanup to the pre-armed SDK safety check.
Completion cleanup prearms one short check using the one-second completion
callback budget before checking its interaction generation or live health. A wake
handled during the invocation can invalidate the completion generation even when
the child later drains; only the subsequent expiry may evaluate fresh ownership
and health. The same check covers the entrypoint callback still holding its active
count. If work or uncertainty remains at expiry, the normal recovery interval
resumes. A proved warm conversation replaces that check with its absolute receipt
expiry. No stale completion gains permission to destroy a newer interaction.
A valid receipt within the ten-minute window schedules its absolute expiry.
Missing receipt metadata grants no idle warmth; the active-work count still
protects old children during rollout. A missing completion notification or DO
reactivation converges through the persisted SDK check and live child health.
The platform activity timer uses the same safe-stop decision as a fallback;
generic renewal cannot move the receipt deadline. A shell already stopped by
invocation completion is not destroyed again.
Each invocation runs in-process through `packages/assistant-runtime` with
per-user warm workspace roots and invocation-local cache/temp roots. Runtime
effects use internal virtual hosts and write-fence headers instead of
per-invocation outbound proxy tokens or dynamically installed outbound
handlers. The runner does not run a separate post-request PID sweep over the
native Codex App Server; warm lifecycle is owned by the existing Codex
app-server slot and explicit runner cleanup paths.

The pristine-inventory, direct cold-start, and deploy-smoke paths give each native
TCP readiness request a 1.5 second deadline and retry sequentially on the
existing 250 ms interval. The overall readiness budget is unchanged. A probe
timeout cannot publish `healthy`, call workspace code, or fail the container by
itself; the patched Containers helper awaits the aborted request before
retrying, and only its existing successful lifecycle path publishes healthy
state and runs `onStart`. Its implicit `containerFetch()` auto-start fallback
retains the upstream five-second default.

Legacy artifact `GET` requests attach a validated read-purpose header and one
UUID correlation id that is stable across replay-safe retries. Runner and Worker
structured logs use only those fields plus bounded timing/status metadata; they
do not log artifact hashes or bodies.

The warm shell is destroyed when an invocation fails, warm health is stale,
deploy smoke finishes, explicit cleanup is called, a settled terminal
invocation passes the shared lifecycle proof, or Cloudflare reports idle
activity expiry and that same proof succeeds.

Foreground progress recovery is write-fenced instead of container-destroy
driven. A write fence is commit authority, not liveness proof; the exact wake,
replacement, ambiguous-wake, and fresh-startup retry contract is documented in
`agent-docs/references/hosted-runtime-protocol.md`. Live runner side effects validate the runtime-kind write fence by attempt,
generation, and user identity. Hosted OpenAI provider egress resolves the
platform's native container identity and validates its bound member, registered
invocation, and usage-settlement state before sending the request upstream.
Workspace version remains a checkpoint/restore freshness guard, not generic
side-effect authority.
Active, unsupported, error, and timeout liveness outcomes preserve the write
fence. Only explicit inactive or mismatch proof, or exact successful
completion, may enter the corresponding identity-safe recovery or clear path.
A matching `inbox_media_retention` orchestration recheck acknowledges an exact,
healthy active invocation as `already_running` without sending a container wake.
The finite retention checkpoint treats a pending wake as an interruption, so a
same-mode recheck must not interrupt its own work. Existing abort, failed-cleanup,
transport-uncertain and pointerless recovery checks remain authoritative; this
shortcut never treats a preserved uncertain operation as healthy. A foreground
request retains the earlier retention-preemption branch.
Lifecycle and liveness health observations use the native container TCP port,
which cannot implicitly start a stopped container. Cleanup recognizes native
stopped state even if the SDK's cached lifecycle state still says running.
Explicit readiness retains its separate authorized startup path; ambiguous
health or active work still prevents cleanup.
Cloudflare sends the owner route's `complete` command for an exact successful
completion, adding the container name once the native invocation settles.
Web sends Temporal a `runtime_owner_released` hint on every successful final
release; early completion, duplicates and stale commands send none.
The Worker always sends `immediateRecheckRequested: false` for compatibility
with Web's parser and live protocol admission; Web ignores its value.

## Deploy Artifacts

`pnpm --dir apps/cloudflare deploy:artifacts` prepares:

- `apps/cloudflare/.deploy/runner-bundle/`
- `apps/cloudflare/.deploy/wrangler.generated.jsonc`
- `apps/cloudflare/.deploy/worker-secrets.json`

`pnpm --dir apps/cloudflare deploy:worker` is the canonical cut because it renders environment-specific deploy config, worker secrets, the hosted email send binding restrictions, and the cached native runner base image before upload; its apply step also runs deploy preflight before direct Wrangler upload.
Deploy smoke pins the 100% Worker version, verifies the response-reported version metadata, and, when enabled by the workflow, runs a signed managed-container smoke that compares the live runner bundle/source fingerprints and public Murph release SHA with `.deploy/runner-bundle/.murph-runner-bundle-manifest.json`. The release SHA identifies the checked-out public base commit even when the protected private workflow composes its private runtime assets into that checkout; the source and bundle fingerprints identify the resulting composed artifact. A missing or malformed public release SHA is rejected. A Cloudflare version id or the private deployment-workflow commit is not release provenance. The same smoke can mint an actual R2 S3 presigned PUT URL, upload a payload larger than 150 MiB from the container, verify the object size through the Worker R2 binding, and delete the smoke object.

See [DEPLOY.md](./DEPLOY.md) for the exact GitHub environment surface, lifecycle rules, and smoke workflow.

### Patched Codex runner package

The runner base image owns the native Codex build. Its Dockerfile pins the upstream
release archive, Rust builder, and matching npm helper package, applies
`patches/codex-websocket-ack.patch` and
`patches/codex-prompt-cache-retention.patch`, and replaces only the CLI. The bundled
Code Mode host, shell resources, and sandbox helper remain from the same release. The image
records the upstream revision and combined patch SHA-256 in `murph-source-revision`.
Cargo concurrency is capped at two jobs so a high CPU count does not expand the
native build's memory demand; the upstream release optimization profile is kept.

The WebSocket customization bounds the first WebSocket response frame to
15 seconds while preserving the normal stream idle timeout after acknowledgement.
This recovers silently dropped warm sockets without interrupting valid slow
reasoning or compaction. The separate cache patch opts conversation reply turns
into twelve-hour retention and preserves lifetime usage; other turns and
compaction keep provider defaults. Config loading uses upstream defaults.
Isolated provider fixtures prove hosted behavior; local subscription journeys
reuse personal configuration and are developer evidence, not isolated proof.

Browser live voice and its native wire adapter are retired; the Worker denies
public Live creation and attachment. Historical usage remains readable.

`runner:docker:base` fingerprints the complete Dockerfile and both patches. Native
helpers come directly from the matching checksum-pinned npm platform archive;
neither helper extraction nor Rust compilation depends on the runtime Node image.
A Node-only refresh changes the final image fingerprint while leaving native
compilation inputs unchanged.

The protected-main base-image publisher exports intermediate BuildKit layers to
`ghcr.io/cobuildwithus/murph-cloudflare-runner-base:buildcache-main` in `mode=max`.
The protected publisher and explicitly authorized local prebuilds write the
cache; ordinary local builds, PR checks, and the private protected deploy build
import it read-only. Published image reuse still requires
the complete source fingerprint. A cache miss compiles the exact pinned source
and runs all existing image checks. The compiler output layer retains only the
installed binaries, not Cargo targets and downloads. The publisher is serialized
without cancelling an active build when main advances. The first publication
seeds the cache; subsequent timing must be measured from actual build receipts.
The native permission workflow re-solves the prepared native target with invalid
Node pins and requires the Cargo vertex to report `CACHED`, recording elapsed time
without rebuilding or exporting a second image. Native package updates must update
the archive checksum alongside the version.

### Prebuild the native image locally

With explicit operator authorization, use the existing publisher before merging
native-image changes or starting dependent CI. It uploads both the Linux/AMD64
image and its intermediate compiler cache to GHCR:

```sh
pnpm install --frozen-lockfile
CODEX_CARGO_JOBS=2 pnpm --dir apps/cloudflare runner:docker:base -- --push
pnpm --dir apps/cloudflare runner:docker:base -- --wait-published
```

Docker must already be signed in to GHCR with package write access. GitHub's
[Container registry guide](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
documents authentication with a classic personal access token carrying
`write:packages`; a working `gh` repository login alone does not establish
registry write access. Keep credentials in the Docker credential manager.

Use a Buildx builder supporting registry cache export. Docker's default driver
supports it with the containerd image store; otherwise create a dedicated
builder without changing the globally selected builder:

```sh
docker buildx create --name murph-native-publisher --driver docker-container
BUILDX_BUILDER=murph-native-publisher CODEX_CARGO_JOBS=2 \
  pnpm --dir apps/cloudflare runner:docker:base -- --push
```

Reuse that named builder on later runs. The publisher writes the shared version
tag, exact source-fingerprint tag, and `buildcache-main`; publish only the
intended reviewed source and coordinate with an active publisher. Complete the
upload before starting CI: an already-running build does not adopt a cache
published partway through its solve. Keep the two-job setting aligned with CI;
changing this build argument invalidates the compiler layer's cache key.

Apple Silicon builds the required AMD64 image through emulation, so local
compilation is not necessarily faster. The benefit is preparing the artifact
before CI needs it. The native sandbox proof still requires a native AMD64
host. CI continues source-fingerprint checks, forced source builds with imported
BuildKit cache, smoke tests, and the protected production deployment.

### Updating the native patch

To update the patch, regenerate it against the exact pinned release, retain its
focused upstream tests and generated protocol schemas, and run
`pnpm --dir apps/cloudflare verify:codex-upstream-source`. Keep the release's
matching npm helpers and sandbox checksum aligned when changing the version.
Focused upstream Rust tests also need that release's Code Mode helper: a partial
Cargo build may omit it and fail during startup prewarm before a turn is exercised.
Supply the matching package's `bin/codex-code-mode-host` through the test harness's
`CARGO_BIN_EXE_codex-code-mode-host` environment variable when it is not built locally.
The runner permission workflow extracts the actual image's CLI and checks websocket fallback, provider-route inventory, and sandbox confinement. Local hosted development uses this same
image recipe; no manual binary installation or separate release service is needed.

### Astra model catalog

The default runner catalog includes Terra, Sol and the supported Luna models.
Web selects the expanded `.astra` catalog for an eligible managed OpenAI
workspace. Codex 0.173.0 bundles the product models. The runner keeps the
pinned 6.2 launch entries to preserve hosted attachment support, including
audio on Sol. Both catalogs use mixed Code Mode. Scheduled Flex work uses
a separate catalog. The image validates all three at build time.
Hosted Sol and Astra keep their 272,000-token context limit for turn-level
usage accounting.

## Workspace restore benchmark

See [the restore benchmark](scripts/benchmark-workspace-restore.md) for a
synthetic 50 MiB encrypted snapshot, real local HTTP transport, production
restore timings, content verification, and a fixed-resource Linux command.

## Focused runner verification

`pnpm --dir apps/cloudflare typecheck` generates the Web-owned Prisma client
before checking the shared test support. Set `MURPH_PRISMA_SKIP_ENV_FILES=1`
for synthetic proof that must not read local dotenv files.

Use `pnpm --dir apps/cloudflare runner:bundle --offline` when the existing pnpm
store contains the complete pinned dependency graph. Missing cache entries fail
without registry access; the frozen install and patch checks remain mandatory.
The old `--skip-bundle-only-dependencies` option is rejected before assembly
because a runnable bundle requires the CLI it would omit.

Run artifact-producing Cloudflare tests and `pnpm verify:cli` sequentially in
a single checkout. Separate checkouts can run independently; both commands
consume generated workspace distributions.

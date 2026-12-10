# Deploying The Cloudflare Execution Plane

This document covers the narrow Cloudflare deploy surface for hosted execution.

- `apps/web` remains the canonical owner of hosted product facts and lifecycle state.
- `apps/cloudflare` owns execution coordination, encrypted runtime blobs, the native runner container, and the public/internal execution routes described in [README.md](./README.md).
- Private `cobuildwithus/murph-cloud` owns production/preview GitHub environments, the protected deployment workflow, and rollback operations. Public Murph retains the source, render helpers, and smoke contracts that workflow consumes, but no deploy workflow or production credentials.

Use `cf` by default for direct Cloudflare API operations, starting with
`cf cli search "<action and resource type>"`; follow the
[operational CLI guidance](./README.md#cli-access-for-operational-reads).
The reviewed, pinned Wrangler deployment helpers below are an explicit exception
until their staged Worker/Containers contract is migrated and tested. A bare
`cf deploy` or `cf migrate` does not replace the protected deployment workflow.

## What The Deploy Flow Produces

`pnpm --dir apps/cloudflare deploy:artifacts` renders:

- `apps/cloudflare/.deploy/wrangler.generated.jsonc`
- `apps/cloudflare/.deploy/worker-secrets.json`
- `apps/cloudflare/.deploy/runner-bundle/`

That rendered surface is then used by:

- `pnpm --dir apps/cloudflare r2:lifecycle:apply`
- `pnpm --dir apps/cloudflare deploy:worker`
- `pnpm --dir apps/cloudflare deploy:smoke`

The rendered deploy helper path is the canonical direct Wrangler deploy contract consumed from the private deployment workflow. The checked-in Wrangler scaffold remains useful for local development, but production deploys must run from private Murph Cloud and use the rendered config so hosted email send bindings stay environment-specific and sender-restricted.
`deploy:worker:apply` validates the generated Wrangler config, worker secrets payload, and `.deploy/runner-bundle/` manifest before invoking Wrangler. The runner bundle manifest records the assembled workspace closure and source/bundle fingerprints. Production assembly now builds the runner bundle first and renders those exact fingerprints into the Worker config; applying after a stale hosted-local bundle, a smoke-mutated bundle, or a config rendered for another bundle fails before upload.
The production helper publishes one immutable registry image, uploads an inactive
Worker version, and uses the native Containers API for image distribution. Normal
releases keep the currently authoritative member application and its Durable
Object namespace. They do not rotate between two positive-capacity banks.
`CF_CONTAINER_MAX_INSTANCES` is one shared budget: subtract any retained legacy
allowance, assign the remainder to the serving member application, and retain one
additional deploy-smoke slot. The unused member application stays at zero.
The scaffold declares the budget on `RunnerContainer`; staging moves that budget
to `NextRunnerContainer` when the live release selects that namespace.

### Web-supplied runtime admission

Roll out this request change consumer first. Merge and deploy the Worker reader
that accepts the optional `admission` on Web OIDC ensure-processing calls, then
verify that serving Workers accept it before merging the separate Web producer
PR. Older Web and signed Temporal calls omit the field and remain supported.
The live Web protocol-admission probe below does not prove this reverse-direction
contract. For rollback, restore and converge Web without the field before
restoring an older Worker reader. Warm wakes retain exact native ownership
checks; cold claims and recovery retain canonical Web mutations.

### Replica upload batches

Deploy and converge Web's additive `admit_batch` and `release_batch` replica
receipt consumer before deploying the Worker producer. Existing single-object
Worker commands remain accepted. The existing live Web protocol admission gate
requires full-size synthetic admission and settlement witnesses from Web's real
replica command parser, so an old Web blocks the new Worker deployment. No
fallback dispatches per-object writes after an uncertain batch response. Before
reverting the Web consumer, first revert and converge every batch-producing
Worker. After deployment verify the protocol probe and inspect bounded replica
rejection and unresolved-upload aggregates; a successful 36-object refresh uses
two receipt callbacks and still produces 36 durable physical-upload receipts.

### Runtime completion consolidation

Deploy the additive Web `complete` ownership command before activating the
Worker that sends it. The existing live Web protocol admission requires early
and settled completion witnesses from the deployed ownership command parser;
an older Web is rejected before Worker activation. Old Workers still use the
supported separate retirement, release, and owner-released requests. Warm
containers keep their existing callback and native settlement receipt contract.
Retain the new Web reader throughout Worker convergence and roll back the Worker
producer before rolling Web below that reader. After deployment, inspect bounded
ownership callback failures and confirm completion still progresses through
retiring to idle without stale attempts changing a successor.

The Worker always sends `immediateRecheckRequested: false`. Web ignores the
value and signals on every successful final release, so a native receipt neither
stores nor rebuilds it. The SQLite column, the required wire boolean and the
protocol witness stay. Older controllers select the column, and a rollback reader
forwards whatever it finds, which Web also ignores. Remove them only after older
controllers and rollback readers have drained and Web's parser and live admission
no longer require the boolean.

### Codex 0.169.0 and GPT-6.2 model rollout

First serve a Web revision that accepts and prices both GPT-6.2 models at
standard and Flex rates while continuing to serve the previous model IDs.
The signed Web protocol probe runs synthetic usage through the allowance
calculator. The candidate Worker requires positive pricing evidence for
both models before it can activate. Existing Sol and Astra preferences start
using 6.2 as soon as the new runtime reads them.

Publish the exact native image and compiler cache, then deploy and converge
the 0.169.0 runner and Worker against that compatible Web revision. Enable
the new Web model choices after convergence. Keep the pricing reader in
service while any runner can submit 6.2 usage, including during rollback.

### Live Web protocol admission

`deploy-worker-version.cli.ts` admits the **served** `HOSTED_WEB_BASE_URL` before
release work and again before each namespace bootstrap, native retirement or
application admission, compatibility activation, and final promotion. Each
boundary then rechecks the current Worker identity. Uploading an inactive version
is not admission; artifact/fleet smoke and native convergence receipts remain
required and do not attest Web compatibility. Retries and worker-only releases
must obtain fresh admission; there is no persisted compatibility receipt or skip
flag.

The signed, bodyless GET `/api/internal/hosted-runtime/protocol-admission` uses
existing Web callback signature verification and replay protection, with its own
system nonce owner (not the Temporal binding-admission contract). The request
binds the protocol version and a fresh nonce in the signed query. The no-store
reply echoes that nonce and contains executable evidence from existing owners:

- The Web runtime-log reader parses synthetic entries for its actual event-code
  enum. The candidate requires its declared producer vocabulary to be a subset
  of the reader's; a future reader's extra codes are allowed. The actual log route and
  probe use the same parser, including `runner.processing_finished`.
- The ownership command parser supplies early and settled completion witnesses.
  The candidate verifies exact attempt/generation, native settlement target, and
  immediate recheck semantics. The probe is synthetic and performs no mutation.
- The normal thread-route authority handler and probe share their response
  builder. The candidate uses the actual Worker response parser on both direct
  and group witnesses, requiring explicit `true` and `false`. Denial, malformed
  audience and inverted direct/group semantics fail closed. The Worker parser
  still accepts legacy authorized responses for callers that do not need an
  audience; the runtime's scheduled-delivery boolean requirement and independent
  callback reauthorization are unchanged.
- The group tool's request and result schemas parse synthetic recap video
  witnesses: one part upload, a write that brings a candidate, a recovery that
  asks for the accepted identity, and a result that names it. A Web that
  predates the recap video fails closed with `recap_video`.

Worker-only releases run both checks too: retaining an image does not prove that
it lacks the audience requirement. Without an attested contract for that retained
artifact, mode alone cannot safely lower the consumer floor. The declared log
vocabulary is conservative (not pruned to call-site reachability); a legacy Web
must gain the compatible reader/response encoding before this CLI can activate it.
Old callers remain compatible with the additive Web response. Neither check
requires equal or monotonically ordered source revisions.

Each admission requires three successful samples, one second apart. Any failed
sample ends the attempt, rather than retrying until a compatible replica happens
to answer. Every sample has a ten-second end-to-end deadline and a 16 KiB streamed
response limit. Only HTTPS origin requests, non-redirected HTTP 200, JSON, no-store
and absent/zero Age are admitted. Authentication failures, unavailable Web,
unknown protocol versions, stale nonce, malformed evidence and missing contracts
fail closed. Diagnostics contain fixed reason codes or locally owned event codes,
not remote response bodies, URLs, signatures or deployment identities.

**Bootstrap:** deploy the additive Web endpoint and compatible readers to the
actual serving Web origin first and finish propagation before deploying this
CLI. A Web revision with no admission endpoint returns 404 and is deliberately
not admitted, even when otherwise compatible. Backport the endpoint with evidence
from that revision's real owners when retaining an older compatible Web; do not
copy a newer revision's claimed evidence. Missing or incorrect callback signing
configuration must be repaired through the existing protected deployment path.
An already-incompatible live pair still needs a compatible Web forward fix; this
guard prevents the next mutation, not damage already in progress.

This is a bounded directed-contract check, not a Git SHA ordering rule or a claim
of global atomic rollout. Three observations cannot prove every Web replica has
converged, nor prevent an independent Web rollback after the check. Keep the
serving alias stable and preserve the required reader floor throughout activation
and subsequent operation. Admission tests event-code parsing and the authority
response encoding, not database route correctness, every log field, or all
Web-to-runtime features. New wire obligations need narrowly derived executable witnesses at
their actual owners, not labels in a general capability registry.

### Retiring the selected-account size experiment

All fresh member allocations use the regular runner fleet. The experiment's
selector, custom sizing, bootstrap and dedicated rollout are removed. The
`SmallRunnerContainer` class and binding remain solely for existing stored
`runner-small--v-...` targets. Fresh preparation and binding are rejected;
existing exact bindings still use the ordinary checkpoint and retirement owner.

Wrangler migration `v9` added `SmallRunnerContainer`. Migration `v10` deleted
`UserRunnerDurableObject`. Normal releases use `wrangler versions upload`
without a namespace migration. Release staging retains the existing small
application's exact image, resources and capacity; its zero-capacity scaffold
entry neither provisions an absent application nor changes a live one. It is
excluded from image admission and native rollout. The regular member budget
and isolated smoke capacity are unchanged.

Ordinary releases retain the small-runner namespace. Deleting it permanently
destroys its data. Before proposing deletion, prove that no persisted runtime
owner references a target in the namespace,
no invocation or instance remains, and the last workspace checkpoint committed.
Zero native instances alone is insufficient. A later reviewed retirement must
use protected `wrangler deploy --containers-rollout=none`, retain regular native
resources and serving release variables, pass Web protocol admission and recheck
live Worker identity immediately before activation. Never force-stop member
work or erase routing state to satisfy drain. Cloudflare's
[Durable Object migration contract](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/)
requires this separate activation; normal version uploads cannot apply deletion.

### Migration and release order

1. Read one authoritative live Worker version, its release manifest, the existing
   application identities and namespace bindings. An old cross-bank pending
   candidate must be reconciled before the first in-place release.
2. Upload the compatible Worker without activating it. If the non-serving member
   application still has capacity, wait for every native instance to stop, then
   re-read drain evidence, reduce only its ceiling to zero, and verify the result.
   Retain its class, binding, image, and previous-release descriptor for cleanup.
   Historical Durable Object records are not running instances. Failed, unknown,
   repeated-cursor, or bounded-out inspection stops the deployment.
3. Read the account's actual CPU, memory, and disk limits and all application
   ceilings. Prove the prospective serving ceiling fits, including smoke and
   unrelated applications. Missing evidence fails closed; published defaults are
   never substituted for measured quota.
4. Admit the isolated one-slot smoke application and wait for native distribution.
   Activate the compatible Worker with the old/target image pair before mutating
   the member image. It keeps the same allocation ID and exact member ownership.
   Run signed `/internal/deploy/artifact-smoke` against the isolated application:
   exact bundle provenance, Codex shell, direct R2 publication, and the configured
   bounded live-model check. This route never prepares serving slots or reads or
   fills standby inventory. An old Worker returns 404 rather than accidentally
   running the serving proof; edge propagation uses the existing bounded retries.
   Failure leaves the serving image untouched and the pending pair available for
   same-artifact recovery.
5. Update the serving application in place and submit a native rolling rollout
   with one 100-percent step. Gradual mode, the default in every context, keeps
   the member application's 20-minute connection-age grace, so recently connected
   shells finish their conversation before replacement. Explicit immediate mode
   stages zero grace and replaces every shell now. Neither mode is an atomic switch.
6. Wait for completed native distribution, then run signed smoke against the
   target image and serving namespace. A final Worker-only activation removes the
   old image from admission while preserving configured pristine standby inventory.
   Verify that this publication did not mutate native applications and record
   the effective config for private release verification.

Cloudflare sends SIGTERM and allows up to fifteen minutes for a selected process
to exit before replacement. Its active grace period is connection-age eligibility,
not an application checkpoint deadline. Existing runner shutdown, checkpoint,
write-fence, and process-generation checks remain required. A shell younger than
the grace is skipped until it is older; most stop first through the conversation
idle TTL and start on the new image. A shell in continuous use past the grace is
still replaced, so this procedure reduces but does not eliminate interrupted warm
shells. The convergence wait allows the grace plus 25 minutes for drain, startup
and observation. See the official
[rollout contract](https://developers.cloudflare.com/containers/configuration/rollouts/).

### Production rollout policy

Preflight and execution share `container-rollout-policy.ts`: ordinary compatible
releases default to gradual, explicit immediate and Worker-only remain supported,
and unknown modes fail before mutation. The private protected workflow already
selects gradual by default. Its separate requirement to use immediate when
predeployment E2E gates are deliberately skipped remains in force.

The removed blanket immediate-only rule described earlier audience-key,
selector-scope, and schema-v16 first-writer migrations. It was not a live check of
whether those migrations had converged. Runtime schema floors (currently 19),
exact image-pair admission, audience/selector ownership, and effect persistence
checks remain unchanged. Removing the mode restriction does not declare an
unknown deployed image compatible or remove a rollback floor.

Before a gradual release, establish the exact serving baseline, its completed
native distribution, and compatibility of the staged Worker with both baseline
and candidate images. Exercise applicable persisted state and mailbox formats;
identity fingerprints alone do not prove protocol compatibility. A new writer
that cannot coexist with the baseline requires a consumer-first compatibility
release, an explicit immediate transition where the owner contract requires it,
and normal convergence proof. Keep the first-writer instructions below for those
transitions; immediate minimizes the mixed window but does not eliminate it.

Release order: a workflow run resolves public `main` when it starts, and its gates
can outlast a later run's, so a run started earlier can reach the serialized
deploy job after a newer release went live. Before any upload, image work, or
activation, the deploy CLI compares the bundle's public release SHA with the
serving runner release's `releaseSha`. It refuses when the live release already
contains this one (a strict Git ancestor), and also stops if it cannot fetch or
compare those commits. Equal SHAs (reruns and recovery), newer or diverged
releases, and live records that predate release SHAs proceed. The check fetches
commit objects only into a scratch repository, so the shallow deploy checkout is
untouched. Intentional rollbacks still go through a revert on `main` or an
explicitly approved Cloudflare rollback, never by redeploying an old run.

The single step is not an application-health approval and not a
maximum-unavailable guarantee; connection-age grace, not percentage cohorts,
paces replacement. A failed job or smoke
does not stop an already accepted automatic rollout. Native manual progression
needs separate hosted hold/retry proof before it can provide that additional
control. No manual scheduler or automatic rollback is introduced here.

### Meal upload-link reader floor

Deploy and converge the optional canonical meal `uploadId`, encrypted
`mealPhoto.uploadId`, and nullable Browser Vault projection readers before
shipping the upload writer. This reader release does not populate IDs. The
previous strict canonical/wake parsers reject the new fields, and previous Web
rejects non-null projection IDs. After the writer ships, retain the reader
release on every Web/runtime rollback target. Use the normal native distribution
and signed deploy checks to prove reader convergence before writer admission.

### Meals action consumer floor

The companion Meals routes ship in Web before the runtime. Web requires a
generation-17 Browser Vault replica with a structured Meals section for both
reads and removal; earlier replicas return `MEALS_PROJECTION_UNAVAILABLE` and
cannot enqueue `meal.delete`. The runtime publishing that projection must also
include the typed `deleteMealRecord` consumer. No read wakes the runtime to
force publication. After admission begins, retain that consumer on every
rollback target: queued actions use the existing closed encrypted member-action
union and cannot be read by the pre-Meals runtime. Complete the normal native
image rollout and signed deploy checks before declaring the runtime deployed.

### Meal-name repair retirement

Deploy Web first to remove the Ops repair endpoint and dispatch path, then deploy
and converge the hosted runner. Do not run another repair. During Web-first skew,
old runners can still post already-computed receipts: Web retains their result
reader. Old Web requests reaching a new runner are decoded and completed as
`unchanged` through normal checkpoint/outcome recording, without model calls,
meal writes or usage. Restored pending requests follow that same no-op path;
already-recording outcomes can finish their existing receipt handoff.

The portable repair progress descriptor is a tombstone so old snapshots remain
valid; progress is never resumed. Historical usage rows keep their existing
accounting and display. No migration is required. Retain legacy request/result
readers until old producers, mailbox rows and snapshots have drained. A rollback
to the removed executor can resume pending repair work, so keep Web dispatch
removed and prefer a forward fix; any rollback requires explicit authorization.

Verify the Vercel production deployment and removal of the Ops route before
starting the runner deployment. Complete native image convergence and the signed
runtime deploy smoke, then inspect bounded runtime error aggregates for mailbox
or checkpoint regressions. Old warm runners retain their old code until native
convergence; retirement is complete only after both deployments are verified.

### Common-media secure file reader floor

The common-media reader release broadens secure-file MIME validation and generated
file cleanup, while a temporary legacy-extension gate in
`requestAssistantVaultFileSend` keeps new approvals on the existing document/ZIP
formats. Deploy that reader-only release and prove native runner convergence
before deploying the separate writer release that removes the gate. Old and
reader-only runners can coexist because neither produces new-format intents.
Web and Worker persisted `vault_file` schemas already accept the MIME strings;
there is no schema migration or Web-first dependency.

After the first common-media approval intent or checkpoint, the reader release
is the rollback floor: pre-compatibility runners can reject retry reads and
prune active generated media. Roll back the writer to the reader-only release
if needed, retaining its expanded read/cleanup map. Do not treat immediate
rollout alone as proof that old readers cannot see new state. Confirm the exact
reader bundle has converged, then exercise image/audio/video approval and retry
and check bounded unsupported-type and missing-file diagnostics after enabling
writes. Existing attachment limits and approval authority remain in force.

### Native usage denial floor

An unknown usage settlement is denied natively before Web is told to revoke the
attempt. That Worker needs every runner controller on #4646 or newer. An older
controller answers denial with an `UPDATE` that records nothing once a racing
success has removed the pending row, then acknowledges it. Web is revoked while
provider access stays open.

Controller and Worker ship from one script, so release order cannot separate
them; the gate is time. An inactive Durable Object starts on the latest version
at its next request. An active one keeps its code until it hibernates or reaches
the deferred `max_delay`, then resets. This repository sets no
`code_update_strategy`, so that delay is Cloudflare's 300-second default. Before
the first deploy of the denying Worker, a version carrying #4646 must have been
at 100% for that delay plus at least a minute, with no rollback since. Observed
resets have landed up to 25 seconds after the delay.

The protected workflow's log names each activated version and its time. For
corroboration without production secrets, count `murph-hosted` rows by
`$workers.scriptVersion.id` with `cf observability telemetry query`: nothing may
appear on a version below #4646 after its last `Durable Object reset because its
code was updated`. This cannot prove the drain alone, because invocation logs are
off and the settlement RPCs log nothing. The time bound is the gate.

Once the denying Worker is live, a rollback below #4646 needs affected generations
settled first: let every generation live at that point complete or be replaced,
because registering the next generation clears its rows. Stored denials survive
such a rollback, since older controllers delete only pending rows. Until those
generations end, though, a Worker still on this code can have its denial dropped
by an older controller, and a later unknown settlement leaves a pending row that a
replay clears. A rollback that stays at or above #4646 needs no wait; it only
reopens that replay window for later unknown settlements. Any rollback still needs
explicit permission.

### Identity, recovery, and capacity

`HOSTED_EXECUTION_RUNNER_DEPLOYMENT` retains active, candidate, and previous
records. During an in-place transition, active and candidate share the permanent
allocation ID and bank, but record separate exact bundle/source fingerprint
pairs. The candidate also records the immutable image, commit provenance, and
execution configuration before native mutation. Runtime admission accepts only
those complete pairs, never mixed fingerprint halves or arbitrary historical
images. Promotion changes the executing image without aging out member bindings.
The other bank's previous descriptor remains available solely for existing
retained ownership and cleanup; fresh allocation selects the serving bank.

During an in-place image transition, configured pristine standby inventory stays
eligible for preparation, claims, and refill. Both health gates admit the same
complete active or candidate image pair; all pristine and immutable member-binding
checks remain required. Native replacement can still require a slot to restart
and reprove readiness. Promotion narrows admission to the candidate image.
Worker-only deployments
preserve an existing pending pair and all member images and capacities; only the
smoke artifact changes. They never silently cancel a pending image rollout.

A failed native mutation or smoke leaves the compatible Worker and immutable
pending target in place. Retry the same artifact: reconcile an accepted active or
completed rollout by its version and exact configuration before issuing another
request. An interrupted PATCH without rollout evidence completes the pending
rollout; a conflicting candidate or unrelated active rollout requires explicit
reconciliation. Application target equality alone is not distribution proof.
There is no automatic rollback, capacity reduction, or message-processing restart
loop. A rollback below the compatible deployment reader is unsafe once a same-bank
candidate has been published; rollback remains a separately authorized operation.

The protected workflow and existing expected-live-version checks serialize this
operation. Breaking Worker/runner protocols still require a consumer-first
compatibility release before the new writer or image. Worker version commands
preserve secrets and non-versioned settings; namespace bootstrap, triggers, and
non-versioned infrastructure changes remain separate operations. Do not replace
this sequence with a full `wrangler deploy`, which is nontransactional across
Worker activation and container changes.

The conservative capacity target is 702 member-application slots plus one smoke
slot. At two vCPUs per container this reserves 1,406 vCPUs and leaves about 700
member-bound slots after two standbys. Against a measured 1,500-vCPU limit that
leaves 94 vCPUs before other applications. Require fresh CPU, memory, and disk
accounting and preserve an explicit operational margin. A 748-slot ceiling plus
smoke would consume 1,498 vCPUs and leave almost no CPU headroom; it is a maximum
arithmetic case, not the recommended deployment target. Quota headroom does not
make a member's exact container interchangeable with an unused slot. Actual
account limits and current instance resources govern admission. The
[published limits](https://developers.cloudflare.com/containers/platform/limits/)
are context, not production evidence. Changing the protected environment's ceiling
is a separate rollout action after this source release is verified.

Provider failures retain bounded, redacted operation/status/code explanations.
Drain inspection requests up to 1,000 rows per page and is bounded to 100 pages,
10,000 native rows, and twenty minutes. Cursor values and raw private provider
responses are excluded from diagnostics. Native rollout convergence is bounded
separately and must finish before removing the compatibility pair.

The deploy helper also rejects generated config or secrets that no longer match the current environment, and rejects runner bundles assembled with `runner:bundle:assemble-only` so smoke-only build shortcuts cannot be uploaded as production artifacts.
Every protected deploy must set `HOSTED_EXECUTION_DEPLOY_TAG` to the private
workflow run and attempt identity. The direct deploy emits one ephemeral
`container_release_receipt` containing schema version 1, that tag, Wrangler's
exact Worker version ID, and one sorted entry per rendered container: application
and class names, `created`/`updated`/`unchanged`, the provider application
version, and a SHA-256 digest of the provider image reference. The helper keeps
raw application IDs, image references, account identifiers, tokens, and provider
errors out of the receipt. Exact-name application discovery uses the provider
list only to resolve one application identifier; both the pre-deploy and
post-deploy receipt snapshots come from that application's detail endpoint.
Native provider read failures retain the existing fail-closed error and append
only a closed operation (`list`, `detail`, or `rollout`), read stage (`transport`,
`http`, `json`, or `validation`), and an integer HTTP status from 100 through 599
when available. The diagnostic survives the enclosing receipt-reader catch;
arbitrary callback errors remain redacted. Response bodies, URLs, identifiers,
credentials, and upstream error causes or stacks are never included. This adds
no calls, retries, or timeout changes; later release-contract validation keeps
its existing errors.
The receipt is assembled after native distribution completes and records the exact
resulting application version and image digest. A resumed deployment may record
completion of its existing pending rollout when the original target version and
image match exactly. Worker-only retention can preserve an unchanged pending
rollout, but a full image release cannot finalize while distribution is active.
A later protected observer must match the receipt to 100% Worker traffic and the
final container versions, image digests, capacities, and rollout outcomes.
Docker runner smoke derives a separate `.deploy/runner-smoke-bundle/` from the validated production bundle and overlays smoke-only entrypoints there, so the production `.deploy/runner-bundle/` remains the deploy artifact after smoke.
Runner bundle assembly esbuild-bundles two boot-critical surfaces with byte budgets and assembly-time probes: the in-container `vault-cli` binary (`scripts/runner-bundle/bundle-cli.ts`) and the container entrypoint itself (`scripts/runner-bundle/bundle-entrypoint.ts`, output `dist-bundled/`, run by the image CMD). The Node-only CLI chunks use native UTF-8 output so existing Unicode literals are not expanded into ASCII escapes; assembly retains absolute entry-chunk and static-startup-closure caps, while canonical Ubuntu x86_64 host-support CI builds the exact candidate and its exact first parent in isolated sibling checkouts and permits total output growth only up to `max(96 KiB, floor(1% of base total))`. The CLI probe creates private synthetic initialized-vault fixtures, requires exact bundled/unbundled parity for populated `memory show --format json`, and separately preserves the successful empty result when canonical memory is absent. The bundled entrypoint cuts cold-boot module loading from ~960 file reads to ~27 chunk reads on lazily pulled image layers; package resolvers that derive asset paths from their own module location are pinned to the installed package copies via Dockerfile ENV (`MURPH_ASSISTANT_SKILLS_ROOT`, `MURPH_ASSISTANT_CLI_SURFACE_PREBUILT_ARTIFACT_PATH`, `MURPH_HEALTH_COMMONS_PACKAGE_ROOT`). Health Commons stays installed in the runner bundle for its compact protocol, biomarker desired-direction, and Goal-index artifacts, while its JS is inlined and assembly probes set the same package-root pin for bundled and unbundled parity. The broader web-only Health Commons artifact tree remains excluded; only the compact `generated/web/browse/goals.json` runtime index is retained. Zod stays installed for deferred package-loader paths, but production assembly removes declaration files, TypeScript source, the legacy v3 runtime, and unused mini variants after verifying that staged JavaScript imports only the retained root and v4 surfaces.
The entrypoint bundler resolves its working directory to the canonical staged root.
Emitted source comments and chunk hashes therefore stay independent of checkout
and temporary-directory lengths; the existing startup byte caps still measure
the actual emitted artifact. Lazy-chunk probes resolve metadata paths from that
same root, including when the supplied staging path goes through a symlink.
The standalone installer seeds registry resolutions from the committed production graph selected by `pnpm list --prod --depth Infinity --lockfile-only --json` for the runner and its packed workspace closure. Web-only package versions are excluded from that seed, so adding a Web dependency cannot silently select its newer version merely because the root lockfile contains it. Workspace tarballs, registry integrity checks, release-age policy and exact patch application retain their existing owners.

The device-sync package boundary suite also walks the static source graph from the runner's runtime-config entrypoint and rejects provider runtime modules, importer modules, and the Junction SDK. This focused gate catches boot-closure ownership regressions before the packed-bundle guard validates the final esbuild metafile.
Hosted assistant delivery recovery now relies on committed side-effect state inside the encrypted workspace and the web-owned hosted workspace checkpoint.

## Assistant Runtime Issue Provenance Rollout

Apply the nullable `hosted_assistant_runtime_issue.runtime_attempt_id`
migration and deploy the Web issue importer first. Then deploy the Worker and
runner bundle through the canonical Murph Cloud workflow. During that bounded
skew window, older runners continue to emit legacy issue records with null
release, runtime, and attempt provenance; the new Web importer accepts those
records, and no historical backfill is required. Require managed-container
smoke to report the exact release SHA and bundle fingerprints, and wait for the
normal rollout to converge and older containers to drain before using
provenance completeness as an operational signal.

Roll back the Cloudflare Worker/runner producer first, then Web if necessary;
leave the additive nullable migration in place. After deployment, inspect only
bounded aggregate counts of populated versus null provenance fields and
redacted error/event codes. Do not expose attempt IDs or issue rows in deploy
logs or durable artifacts.

## Hosted Runtime Terminal-Event Rollout

When the runner adds a strict hosted runtime event code, deploy Web's shared
hosted-execution reader first. Next deploy the Cloudflare runner bundle with
immediate convergence and let older containers drain. A new runner must not
write the event to an older Web reader because the older strict registry can
reject the bounded runtime-log batch.

Roll back the runner writer first and let the newer event drain before rolling
back Web. After deployment, use a bounded time window to compare aggregate
empty `mailbox.imported` attempts with `runtime.invocation_finished` attempts
and confirm the Web ingest-rejection aggregate remains zero. Keep the proof
deidentified: report only aggregate counts, not attempt IDs or row payloads.

## Cold-Path Step Telemetry Rollout

Web and the Worker may deploy in either order. A Web direct ensure reads the
Worker's step timings from an optional response header that Web sanitizes
against its own contract; old Web ignores the header and an old Worker sends
none. The slot still advertises `preparesSupervisedLaunch` so an older Worker in
the rollback window keeps sending launch facts; the new Worker always sends
them. Runner `/health` no longer returns process-start and listen timestamps,
which the Worker already treated as optional. After deployment, confirm with an
aggregate-only query that new direct cold traces carry
`runnerTargetPathKind` and the step `*ElapsedMs` leaves.

## Gemini Video Analysis Rollout

Deploy Web's dual Gemini 3.8/3.7 usage-record acceptance and date-bound pricing
first. Next, map the platform-owned `GEMINI_API_KEY` in the private Murph Cloud
workflow and GitHub Environment without exposing its value to the public
repository, only after vendor approval confirms that the exact hosted Gemini
project has the applicable paid/no-training controls required by Murph's
health-data policy. Key presence alone does not prove those controls. Finally,
deploy the Worker and runner bundle with the compatible egress reader active
before a new runner request path can reach it. The runner receives only the
normal injected-credential sentinel; the Worker owns the real key and
substitutes it only after the exact Gemini request passes authorization and
shape validation. During this rollout the Worker accepts the 3.8 path with the
two current profiles—standard 1 FPS or detailed-motion 5 FPS with medium
thinking and no explicit output-token cap—and the previous 3.7 path with those
same profiles or only the exact older 1 FPS, low-thinking, 1,800-token shape.
The capped profile is never valid on the 3.8 path.

Do not deploy the Cloudflare producer ahead of Web pricing: warm 3.7 runners
can continue to publish usage while new 3.8 runners start. Usage-record failure
does not withhold a successful analysis, but it would undercount allowance
usage. Missing key configuration is fail-closed and omits
`murph.analyze_video`. During this update, an old runner continues to emit the
3.7 path while a new runner emits the 3.8 path with either current profile; the
compatible Worker derives the usage model from the exact path and accepts all
three deployed path/profile combinations without permitting arbitrary models,
FPS, thinking, or output settings. Both generations expose the tool for private-direct turns
and authenticated Linq/Telegram group turns with accepted user-action input.
Any authenticated group participant may request analysis of another
participant's video in the same accepted group turn; unverified external groups
continue to omit it. New requests choose the mode before egress and never retry
the clip at another rate. An eligible turn may receive the schema before its
accepted input has video authority because the provider tool set freezes at
turn start; this lets the first live-steered video be frozen and authorized
before tool execution in that same turn. There is no schema, backfill,
dual-write, or stored compatibility state.

Do not revert the compatible Worker while a new runner can still emit the 3.8
path. Disable the tool or roll back the runner writer to 3.7 first, drain warm
3.8 runners, and only then revert the reader; the Web dual-model usage reader
and pricing branch are safe to leave in place. Post-deploy, use consented short supported
videos in a private direct conversation to verify one ordinary request selects
standard 1 FPS and one rapid-movement or exercise-form request selects detailed
motion 5 FPS. Confirm both finish with one Gemini 3.8 call and one usage record
whose requested model and pricing version name 3.8.
Then use one consented group video and verify the same single-request result
when its uploader requests analysis. Have a different authenticated participant
request analysis of a second consented group video and verify the same result.
Inspect only bounded status/error aggregates and token counters, never media,
prompts, paths, request or response bodies, sender handles, or credential
values.

### Hosted inbox video transience rollout

Deploy the snapshot-excluding Worker and runner bundle with immediate
convergence, then prove older containers have drained before deploying Web with
`20260824010000_rearm_hosted_inbox_video_retention`. The migration advances the
CAS version and makes every snapshot-bearing workspace due on the existing
indexed inbox-media-retention lane; it does not scan members or introduce a new
scheduler. Do not apply the migration while an older runner can still publish a
snapshot containing ordinary inbound video bytes.

After the migration, invoke the existing authenticated retention cron
serially—not concurrently—until an aggregate database check reports zero due
workspace retention wakes. Each invocation retains the existing five-workspace
admission bound; serial repetition accelerates this one-time privacy drain
without widening runtime concurrency. Confirm replacement checkpoints are
advancing, snapshot failures remain bounded, and replaced snapshot objects are
entering the existing orphan-cleanup lifecycle. Inspect only aggregate counts
and redacted event codes.

Once the first re-armed workspace publishes an exclusion-capable snapshot, that
runner is the rollback floor until the due queue is zero and old snapshot
objects have drained. Prefer a forward fix. A rollback below the floor requires
stopping retention admission and proving no replacement or restored workspace
can be written by the older runner. The ordinary video-analysis behavior,
image/audio retention windows, and explicitly durable raw references remain
unchanged.

## Assistant Turn-Profile V2 Rollout

Deploy Web's shared hosted-execution reader first; it accepts both v1 and v2
turn profiles. Then deploy the runner bundle, whose assistant producer writes
v2 only. There is no dual-write or backfill. If a new runner reaches an older
Web during skew, Web drops only the optional v2 profile; the surrounding usage
row and token accounting still persist.

Roll back the runner writer to v1 first, then roll back Web if needed. Verify
the managed runner fingerprint, confirm newly persisted profiles use v2, and
confirm usage rows retain their token totals when optional profile validation
fails. Historical rows remain unchanged.

## Browser Vault Shard Rollout

Deploy the Web dual reader first. It advertises fixed `core`, `metrics-index`,
and `labs` demand plus explicit metric-bucket IDs only when the browser supports
gzip decompression, accepts the legacy encrypted monolith, and retries that
legacy transport when an older Web deployment ignores a missing-shard request.
Next deploy the Worker and runner bundle together with
`container_rollout=immediate`; the generation-10 runner rebuilds the replica
while the Worker atomically publishes the legacy monolith, the three fixed
children, and all 32 deterministic metric buckets. Each child independently
uses identity or gzip encoding before encryption, whichever is smaller. Old Web
and old browser clients omit the capability and continue to receive the
monolith.

Do not roll the Worker or runner below this release after the first
generation-10 bucketed ref is written. That write establishes the bucket-aware
Worker and producer as a hard rollback floor: an older cleanup alarm can consume
the sole top-level orphan candidate without deleting its child objects, leaving
those encrypted objects with no durable cleanup owner. The safe recovery is a
forward fix on this Worker/runner bundle or newer. New Web still accepts an
older Worker legacy response during the pre-write deploy window, but sharded
responses always require an exact ref and authenticated child AAD match.

Browser Vault orphan cleanup records only the top-level object candidate. An
older Worker therefore cannot mistake a current child for an orphan. Current
cleanup deletes the deterministic `.core`, `.metrics-index`, `.labs`, and 32
metric-bucket siblings when their noncurrent top-level candidate becomes
eligible. Because an older cleanup implementation cannot later rediscover
those siblings after consuming the candidate, it is not an eligible rollback
after bucketed publication. If an older Web restore is required, first stop
generation-10 replica production, wait for every admitted Browser Vault direct
PUT to drain, and keep the bucket-aware Worker/runner at or above the hard floor
while the Web restore serves the retained legacy monolith. Keep producing that
monolith until the dual-reader Web release has remained the production and
rollback floor for at least 30 days, matching
`HOSTED_APP_SESSION_MAX_AGE_SECONDS` in Web. After that authenticated
open-browser window has drained and rollback artifacts below the reader floor
are retired, a separate release may remove the legacy producer/ref/reader
together.

Before writing Browser Vault bytes, the Worker admits all 36 uploads through
Web. Postgres checks the runtime write fence and records a receipt for each
upload. The Worker releases receipts after completion or confirmed abort.
Account deletion must reconcile outstanding uploads before its final prefix
sweep. The 60-second post-stop drain applies only to legacy replica receipts
without a multipart upload ID.

The replica write owner encodes the complete plan before `beforeWrite` admits
any PUT or records its top-level orphan candidate. Temporary parsed/split
projection copies are scoped to encoding; only their encoded children escape
into the write phase.
It consumes child descriptors in the existing bounded four-worker PUT pool,
releasing each payload reference when its write settles. Only after every child
worker finishes does it encrypt and write the retained full compatibility root,
even if a child failed. Do not overlap root/base64 envelope serialization with
child writes or retain consumed payloads: these full-buffer copies share the
Worker's isolate budget. Admission remains held through the final root write.
Every planned write is still attempted and settled on failure, and the reference
is returned only if all 36 writes succeed. This ordering changes neither the
50 MiB decoded size guard nor root/child formats, key ownership or AAD. It is a
per-publication memory reduction, not an isolate-wide concurrency limit.

## Vault-Share Delivery Contract Rollout

Deploy the Cloudflare Worker and runner bundle first with
`container_rollout=immediate`, and require managed-container smoke to report the
exact new bundle fingerprint before deploying Web's required
`sourceWorkspaceVersion` parser, absolute effect-deadline parser, and conditional
replacement writer. The runner also marks only actual Web responses so a
proxy-local response cannot release publication ownership early. Old Web
ignores the additive runner request fields, so the first phase keeps projection
working; the source-version fence and shared deadline become authoritative only
after Web deploys. Do not deploy Web first: an older runner omits required
delivery fields and its projection fails closed, retaining the existing
device-sync continuation until a compatible runner handles it.

After both deploys, checkpoint one device-sync update with an active share,
confirm the replacement is readable through the ordinary group shared-data
path, and confirm the managed runner fingerprint still matches the deployed
bundle. Once Web requires the field, the compatible runner is the rollback
floor. Roll back Web before the runner only if necessary; otherwise forward-fix
the pair. Do not add a second retry owner or compatibility watermark.

## Generic Group-Email Cutover

The newsletter deletion is a hard public-runtime and private-skill cutover.
Old runners interpret an untagged `group-health-newsletter` record as email, so
they must never claim an automation created or edited by the new ordinary
recipe skill.

Suspend hosted automation wake dispatch before either producer changes and let
in-flight newsletter turns finish. Keep dispatch suspended while deploying the
matching Web receiver, then the Cloudflare Worker and runner with
`container_rollout=immediate`. Prove the exact runner-bundle fingerprint and
record that public artifact as the hard rollback floor before publishing the
private skill bundle or resuming wakes. The private skill must not deploy
earlier. After it is published, rollback below that public floor or to the old
skill is unsupported; use a forward fix.

New outbox and HTTP writes use only generic group-email keys and proof fields.
The current runner retains bounded readers for old persisted parents and
instructions, but no old runner, Worker, or Web parser is part of the supported
window. Remove the readers after legacy recipes are rewritten, legacy parents
and children drain, and the retired mailbox inventory is empty.

## Provider Media-Effect Rollout

The first runner that writes the true-only physical media-owner fact inside a
persisted provider-message effect must deploy with
`container_rollout=immediate`. Require managed-container smoke to report the
exact new runner-bundle fingerprint before admitting image or voice delivery.
There is no Web deployment dependency.

`HostedUserRunner` constructs its state store before creating any invocation,
workspace snapshot, or container service. This release advances that Durable
Object state to runner schema version 16 at construction. A version-15 Worker
rejects version 16 before it can wake a runner or read an encrypted workspace,
so it cannot send a marked record through the legacy strict outbox parser and
quarantine it during idle snapshot maintenance.

Runner schema version 16 is a hard Cloudflare/runner rollback floor after the
deploy reaches a member's Durable Object. Do not roll Worker or runner below
that floor; use a forward fix on version 16 or newer. The first-writer release requires explicit immediate rollout and convergence;
later compatible releases may use the production rollout policy above. Exact
bundle admission and the runtime schema floor remain enforced. After deployment, prove the managed runner fingerprint, send one
image-plus-link and one text-plus-voice response, checkpoint both workspaces,
and confirm Workers Observability contains no outbox quarantine or runner schema
version failures.

## Outbound Message-Volume Receipt Rollout

Deploy the additive Web receipt migration and signed callback route first, then
deploy Cloudflare/runner with `container_rollout=immediate`. Old runners do not
write Telegram/email receipt markers, so a gradual runner rollout would create
an unrecoverable counting gap even though delivery itself remains safe. Keep the
Web table and callback route available until the new managed runner fingerprint
is confirmed everywhere.

This release advances Durable Object runner state to schema version 17 before
creating an invocation, workspace snapshot, or container service. A version-16
Worker rejects version 17 before it can wake a runner or read an encrypted
workspace, so it cannot pass the new strict outbox receipt marker to a legacy
parser and quarantine the intent. Version 17 is a hard Cloudflare/runner
rollback floor after the release reaches a member's Durable Object. Do not roll
Worker or runner below that floor; forward-fix on version 17 or newer. The
additive Web table and callback may remain deployed during a Cloudflare repair.

After deployment, verify the managed runner fingerprint, record one signed
Telegram receipt and one signed email receipt, replay each exact dedupe key, and
confirm the public total increments once per delivery. Check Workers
Observability for receipt callback failures, outbox quarantine, and runner
schema-version rejection. Also confirm an intentionally failed callback leaves
a bounded assistant wake and succeeds after recovery without provider
redispatch.

## Health-Data Consent Stop-Target Rollout

Deploy the Cloudflare Worker that retains an exact user-control stop target
before deploying the Web health-data withdrawal routes, then deploy Web
immediately. No runner-bundle shape changes, but the Worker changes the meaning
of an existing Durable Object row: after write authority is cleared,
`active_runner_container_name` may remain populated until that exact container
is confirmed destroyed. Withdrawal and account deletion both consume this
pending-stop pointer before acknowledging their respective cleanup boundary.

The retired first-contact shell hint also reserved that exact target before the
container acknowledged registration of its platform-start operation. Its rollout
required Web first, then an immediate Worker rollout: an older Worker could
have started a versioned shell without recording its name, and older Web
admission could not deny a hint queued behind account deletion. The unchanged
response shape allowed Web to deny an absent or suspended member while reporting
a non-revoked consent state; the preceding Worker rejected that combination,
while the compatible Worker accepted both legacy and fail-closed responses.
After the first shell-hint target was reserved, that Worker became part of the
existing hard rollback floor described below. Retiring the optional hint
transport does not remove the exact-target cleanup requirement.

After the first such pending-stop row is written, this Worker is a hard
Cloudflare rollback floor. An older Worker treats the absent active attempt as
no exact target, derives a container name from its own version, and can erase
the retained pointer during account deletion while the intended newer runner
survives.

The consent-aware Web deployment is also a hard rollback floor after it can
record the first explicit `launch.health-data = revoked` event. Retaining only
the signed callback route is insufficient: webhook admission, scheduled sync,
shared-data reads, messaging, and other Web-owned consumers enforce revocation
inside that Web artifact and do not pass through the Worker callback. After the
consent-aware Web deployment is live, do not roll either plane below its floor.
Forward-fix the compatible Web and Worker pair; do not add a callback-only shim,
dual-read consent state, or a second lifecycle owner.

After deployment, withdraw consent while a runner is active and confirm the
stored target clears only after destruction succeeds. Also exercise one forced
container-destroy retry through account deletion and confirm R2 and Durable
Object deletion remain blocked until the same stored target is destroyed.

## Database Health Alert Rollout

Before deploying the Worker version that introduces
`DatabaseHealthDurableObject`, configure the production GitHub environment:

- var `HOSTED_DATABASE_ALERT_ENABLED=1` (leave it unset outside production);
- vars `HOSTED_DATABASE_ALERT_PLANETSCALE_ORGANIZATION`,
  `HOSTED_DATABASE_ALERT_PLANETSCALE_DATABASE_NAME`,
  `HOSTED_DATABASE_ALERT_PLANETSCALE_BRANCH_NAME`, and
  `HOSTED_DATABASE_ALERT_PLANETSCALE_BRANCH_ID`;
- secrets `HOSTED_DATABASE_ALERT_PLANETSCALE_SERVICE_TOKEN_ID` and
  `HOSTED_DATABASE_ALERT_PLANETSCALE_SERVICE_TOKEN` for a dedicated PlanetScale
  token with only the organization-level `read_metrics_endpoints` permission;
- secret `HOSTED_DATABASE_ALERT_LINQ_CHAT_ID` for an existing direct operator
  chat. A second operator chat (`HOSTED_DATABASE_ALERT_LINQ_SECONDARY_CHAT_ID`,
  a different recipient) is optional and currently retired: the deploy strips
  it from the Worker (see `RETIRED_WORKER_SECRET_NAMES`); and
- the already-required `LINQ_API_TOKEN`.

Deploy Cloudflare only; no Web or database migration is involved. Wrangler
migration `v4` creates the database-health SQLite Durable Object namespace,
migration `v5` creates the independent device-webhook Queue-health namespace,
and the generated config installs the shared five-minute cron. The Queue-health
owner reuses these two operator chats and the Linq token, but it has separate
incident, pending-message, and pacing state and never reads Postgres. After
deployment, confirm one scheduled invocation records healthy database and Queue
observations without a Linq send.
Then use the test-only fake-provider coverage for threshold and delivery proof;
do not induce a production database failure or mutate a real counter for smoke.
Confirm Workers Observability contains no configuration or collection failure
codes. Rollback may leave the unused v4 namespace and samples in place; an older
Worker does not schedule or address it, and no Web compatibility window exists.
After the two-recipient Worker has admitted a pending page, do not roll back to
the former single-recipient implementation: it can clear that page after only
the primary provider operation. The two-recipient Worker is the rollback floor
until alerts are disabled or the pending page has cleared.

## OpenAI Authorization Alert Rollout

Deploy this change on Cloudflare only; no Vercel tandem deploy or compatibility
window is needed, and successful OpenAI egress is unchanged. The Worker artifact
and production config must land together with the
`OpenAiAuthorizationAlertDurableObject` export, the
`OPENAI_AUTHORIZATION_ALERT_MONITOR` binding, and append-only SQLite migration
`v6`. Do not alter the existing `*/5 * * * *` cron: this owner uses native
Durable Object alarms. It adds no secret or recipient and reuses the existing
`LINQ_API_TOKEN` and `HOSTED_DATABASE_ALERT_LINQ_CHAT_ID`, plus the optional
secondary chat when one is configured.

The trigger is limited to an authorized OpenAI upstream HTTP 401 or 403 after
Worker key injection, and the singleton RPC contains only `{ status,
observedAtMs }`. The owner persists and coalesces the first page, retries the
exact pending bytes and idempotency key after five minutes, admits at most one
hourly reminder on a fresh failure, and closes after 15 quiet minutes without a
recovery message. Reporting failure never changes the upstream response. It is
scheduled with `waitUntil` when available; when the Containers outbound context
cannot own the promise, only the failed 401/403 path awaits the short Durable
Object admission.

For a safe rollback, deploy a Cloudflare-only compatibility build that disables
the egress call site while retaining the class export, binding, and append-only
`v6` migration so an already-armed retry or quiet alarm can finish. Do not delete,
renumber, or reuse the namespace or migration. No Vercel rollback is required.
For read-only post-deploy proof, compare the active Worker binding metadata with
the generated config, verify checked-in/generated class, binding, and `v6`
migration parity, confirm the cron remains unchanged, and inspect Workers
Observability for the fixed `openai_authorization_alert_report_failed` code. Do
not invoke `reportFailure`, manufacture an OpenAI 401/403, or send a Linq message
for smoke;
the fake-provider integration and Durable Object suites own trigger and delivery
proof.

## Device-Sync Wake Epoch Rollout

Connection-scoped `device-sync.wake` items bind their authority to the
connection row's `connectedAt` epoch. The runner consumes a wake as superseded
when that epoch is absent or differs from the hydrated connection, without
running its hint or queued jobs. Runtime applies echo the hydrated epoch as
`observedConnectedAt`; Web rejects connection, credential, local-state, and
source writes after OAuth replacement changes that epoch.

When hydration accepts a replacement epoch, the same local SQLite transaction
retires queued, retryable, and leased credential-scoped jobs before exposing the
replacement credentials. The existing companion-HRV resource exception remains
runnable because that accepted payload does not depend on provider
authorization. Web performs the matching dirty-state supersession under its
connection mutation lock.

Deploy Cloudflare and the runner bundle first with
`container_rollout=immediate`, and require managed-container smoke to report the
exact new bundle fingerprint. Then deploy Web so new producers append the
epoch. During the short runner-first window, legacy connection-scoped wakes
still hydrate the current Web snapshot but their hint and jobs fail closed;
keep that window short so later scheduled, manual, or provider wakes from the
new Web producer resume ordinary work. Do not deploy Web first: an old runner
does not enforce the epoch.

After Web emits an epoch-bearing wake, the first epoch-aware runner bundle is a
hard rollback floor while such wakes or in-flight work may remain. Prefer a
forward fix. Retaining the new runner while Web is rolled back is safety
preserving but intentionally fail-closed for legacy connection-scoped hints and
may reject old-Web apply parsing, so restore compatible Web promptly.

## Device-Sync Runtime Telemetry Rollout

This cutover is Web-first. The shared `@murphai/device-syncd` and
`@murphai/hosted-execution` packages are build inputs compiled into the Web and
runner artifacts; they are not a separately deployable third plane.

First deploy Web with the expanded runtime-log event parser and the apply
compatibility reader. That Web release accepts
`device-sync.dirty_ack_persistence_failed`, `device-sync.maintenance_failed`,
and `assistant.device_activity_automation_failed`, persists canonical device
failure state without translating it into another job-attempt event, and still
accepts and ignores the legacy optional `failureDiagnostic` apply field from an
older runner. It also allowlists the bounded
`deviceSyncJobTimingSummaries` object array on the existing
`device-sync.pass_finished` event before any runner emits that field. Then deploy
Cloudflare and the runner bundle with
`container_rollout=immediate`. Require managed-container smoke to report the
exact new bundle fingerprint and verify stale warm runners have been recycled
before declaring convergence.

In the converged pair, assistant-runtime device-sync maintenance is the single
emitter of per-attempt `device-sync.job_failed`; Web is never a second emitter.
Keep the legacy apply parser until fleet evidence proves no rollback-eligible
runner can still send `failureDiagnostic`, and remove it only in a later
contracting release. During rollout, confirm a bounded failed-attempt sample
produces one event per attempt, no duplicate Web-owned event, and no strict
runtime-log parse failures.

For job-timing changes, confirm `device-sync.pass_finished` reports the observed
timing count, sample limit, truncation state, and slowest-job summaries. Verify
the summaries contain only provider/job/resource classification, disposition,
durable-progress presence, and bounded phase counts/durations. A timeout-yielded
job must remain queued and report `durableProgressCommitted=false`; a completed
job must report committed progress without exposing its identity or payload.

The snapshot-import optimization expands each bounded timing summary with
Junction inventory/resource request counts and durations, snapshot
normalization/core/write durations, event-identity index duration, and cache-hit
count. Deploy Web first so its runtime-log parser accepts the expanded bounded
object, then deploy Cloudflare with `container_rollout=immediate`. After rollout,
confirm the first event-bearing import in a drain reports a cache miss, later
non-overlapping imports report hits, overlapping corrections report misses, and
the job totals still reconcile to a nonnegative unattributed duration. A cache
hit is an optimization signal only; correctness remains fenced by the live
event-ledger fingerprint and overlapping identity scopes.

If rollback is required, reverse the deploy order: roll back Cloudflare and the
runner first, verify the exact old runner fingerprint across the fleet, and
only then roll back Web. The intermediate pair can have a bounded telemetry gap
because new Web ignores the old runner's legacy diagnostic; canonical failure
state still persists. Rolling Web back first is unsafe because its strict event
parser does not accept the new runner's expanded taxonomy. After the old runner
is proven active, the old Web translator resumes legacy event ownership.

## Group Room-Model Rollout

Deploy the first group room-model release as a Cloudflare Worker and runner
bundle update with `container_rollout=immediate`; no Web deployment is required.
Require managed-container smoke to report the exact new runner-bundle
fingerprint before admitting group turns. Existing per-invocation fingerprint
admission prevents a stale warm container from processing a workspace under the
new Worker contract.

Before a new runner persists the immutable group room-model automation id, the
prior runner remains a safe rollback. After the first such write, the new bundle
is a hard rollback floor for that workspace: an older runner does not recognize
the id's silent maintenance policy and could treat its next due occurrence as
an ordinary deliverable automation. Forward-fix on this bundle or newer rather
than restoring an older runner. After rollout, verify the expected bundle
fingerprint and confirm a due room-model occurrence records no group delivery.

## Conversation Consumed-Watermark Rollout

The exact conversation acknowledgement release changes the durable hosted
pending-input file from v1 to cursor-bearing v2. Deploy the Cloudflare Worker
and runner bundle first with `container_rollout=immediate`, require managed
container smoke to report the exact new runner fingerprint, and only then
deploy Web. Old Web ignores the additive checkpoint field, so producer-first
skew is safe.

The first accepted workspace snapshot containing the v2 pending-input envelope
is a hard rollback floor for that workspace because the preceding v1-only
runner cannot read it. Treat the new runner as the production fleet floor before
admitting turns: after traffic begins, forward-fix the runner rather than
rolling it back. Web may roll back independently while the v2-capable runner
stays deployed. Restoring a v1-only runner requires a separate offline workspace
migration that preserves unresolved input IDs and the batch cursor; Web-first
rollback alone is not recovery proof.

After both deploys, verify the managed runner fingerprint, confirm conversation
lane consumed floors converge toward imported prefixes, and run one Telegram
reply across a controlled reload with no duplicate reply or multi-minute stall.

## Shared Message Targeting Rollout

The first release with shared exact-message reply and reaction targeting must
deploy Cloudflare and the runner bundle with `container_rollout=immediate`.
The bundle contains both the strict `nativeReplyRequested` outbox reader and its
writer, so there is no Web deployment order or feature flag. Require
managed-container smoke to report the exact new runner-bundle fingerprint and
prove its assistant CLI surface contract before accepting targeted turns.

Before the first `nativeReplyRequested: true` intent is written, the prior
runner bundle remains a safe rollback. After that write, the new bundle is a
hard rollback floor because an encrypted workspace, checkpoint, or retained
outbox intent may contain the marker. Do not try to prove an incident-time
drain. Forward-fix on that bundle or newer; do not restore an older runner or
add a dual writer.

After convergence, verify one unselected Linq or Telegram automatic model reply
remains flat, one selected reply with `---` keeps the same native target on
every bubble, and one reaction reaches its selected accepted message. Confirm
no strict outbox parse failures or stale runner fingerprints appear in Workers
Observability.

## Native iMessage Response-Card Rollout

Deploy the first native response-card release as one Cloudflare Worker and
runner bundle update with `container_rollout=immediate`. Before allowing card
traffic, require managed-container smoke to report the exact new runner-bundle
fingerprint and prove the updated assistant CLI surface.

Treat backward compatibility as a permanent traffic gate for every iMessage
app card. Linq capability is not decoder-version negotiation, so a new schema,
discriminator, required field, stricter bound, or changed meaning must not emit
while any previously released extension that can claim the card would reject
it. App Store availability of a new reader does not retire older installed
readers. Before enabling traffic, prove either that unknown clients receive the
last readable envelope, that an explicit capability selects a compatible
envelope, or that every earlier claiming extension already provides a complete
non-interactive recovery for the unknown shape. Otherwise keep the producer on
the prior schema or deterministic ordinary text. TestFlight, App Review,
provider acceptance, delivery receipts, and proof on only the new build do not
satisfy this gate.

An expansion of an existing strict card version has a reader floor even when
its discriminator is unchanged. For the V4 workout expansion above eight
exercises or eight sets per exercise, release the native reader first, deploy
the shared Web parser/static image route second, then deploy the Worker and
runner together with `container_rollout=immediate`. Before expanded authoring,
require the exact runner fingerprint and a successful fetch of an expanded V4
static image from the deployed Web artifact. Keep that Web version available
while any expanded immutable image URL can still be fetched.

Ordinary outbox records and hosted delivery side effects omit the optional
`card` field. A new Worker with an old runner is therefore safe for ordinary
work, although that runner cannot produce cards. The inverse is unsafe after a
new runner writes or emits a card-bearing record or side effect: do not pair
that state with an old Worker.

The prior bundle remains a safe rollback only before the first card-bearing
value exists. After that point, the new bundle is the hard rollback floor for
workspaces, checkpoints, retained outbox intents, and side effects. Forward-fix
on that bundle or newer rather than restoring an older reader.

For the within-V4 bound expansion, the prior Web and runner bundles remain safe
only before the first expanded V4 card is sent or persisted. After that point,
do not roll either reader below the expanded bound. Forward-fix, and if an old
local runner already quarantined an expanded intent, explicitly restore that
intent only after the compatible bundle is live. Monitor for
`outbox.intent.quarantined`, strict response-card parse failures, stale runner
fingerprints, and failed expanded static-image fetches.

## Exercise Routine Response-Card Rollout

The `exercise_routine` discriminator extends the strict assistant outbox card
union. Deploy the Cloudflare Worker operation allowlist before the new runner can
emit `sendRichMessage`, then use `container_rollout=immediate`. An older Worker
returns a non-Telegram policy response. The new runner treats that result as
terminal ambiguity and does not send text fallback. Before routine traffic,
require managed-container smoke to report the exact new runner-bundle fingerprint.

The prior runner remains safe only before the first routine-card outbox intent
is written. After that write, the new runner bundle is a hard rollback floor for
that workspace because an older strict reader can quarantine the retained
intent. Forward-fix on this bundle or newer. Monitor Workers Observability for
`outbox.intent.quarantined`, strict outbox parse failures, and stale runner
fingerprints after rollout.

## Model-Authored Telegram Rich-Content Rollout

The `telegram_rich_content` discriminator extends the same strict assistant
outbox card union. The Worker already allows `sendRichMessage`, so this release
needs no new provider operation or Worker egress rule. Deploy the new runner
bundle with `container_rollout=immediate`, and require managed-container smoke
to report its exact fingerprint before the model can attach this card.

The prior runner remains safe only before the first rich-content card intent is
written. After that write, the new runner bundle is a hard rollback floor for
that workspace because an older strict reader can quarantine the retained
intent. Forward-fix on this bundle or newer. Monitor `outbox.intent.quarantined`,
strict outbox parse failures, and stale runner fingerprints after rollout.

## Telegram Group Presentation-Card Audience Rollout

This release expands the strict audience rule for the existing
`exercise_routine` and `telegram_rich_content` card kinds. Deploy the runner
bundle with `container_rollout=immediate`. Before group-card authoring is
considered converged, require managed-container smoke to report the exact new
runner-bundle fingerprint.

The preceding runner remains a safe rollback only before the first Telegram
group presentation-card intent or hosted effect is persisted. After that write,
the audience-capable bundle is the hard rollback floor. The preceding strict
readers reject the non-direct card, and an old outbox reader can move a retained
intent into quarantine. Forward-fix on the compatible bundle or newer.

After rollout, monitor `outbox.intent.quarantined`, strict response-card parse
failures, and stale runner fingerprints. Restore a quarantined intent only after
the compatible bundle is live, then confirm that the restored card reaches the
same authenticated Telegram group.

Telegram daily-nutrition Rich Messages reuse the existing queryless response-
card image route. Keep that Web route available while sent Telegram or Linq
cards can still fetch their immutable image.

## Private Completion Continuity Rollout

Deploy Web first, then deploy the Cloudflare Worker and runner bundle together
with `container_rollout=immediate`. Only authenticated private-completion
intents write the new strict outbox continuity fields; generic notifications
remain compatible. An old runner cannot parse a retained new-format private
intent, so the first such write is the rollback floor for that workspace.
Forward-fix on this bundle or newer after the floor is crossed.

Recent production evidence showed six total Assistant Ask completion mailbox
items—an upper bound on private completions—and no matching private-completion
or outbox-quarantine runtime-log events over 14 days. Recent successful
protected deploy workflows completed in 8–13 minutes;
immediate rollout makes that one workflow the expected compatibility window.
Require managed-container smoke to report the new runner fingerprint, monitor
`outbox.intent.quarantined` and strict outbox parse failures, then verify one
same-channel private completion is delivered exactly once, never to the group,
and is visible before the next ordinary direct turn, whether that consumer is
an attended member turn, an exact-session scheduled occurrence, or an
exact-session Assistant Ask continuation, and before a direct exact notification
can append newer ordinary-session history.

## Record-Scoped Workout Tracking Rollout

The record-scoped workout release adds optional `memberRepsPerSet` and
`setPlanIsFinite` fields to the strict workout record and changes the bundled
assistant CLI and prompt contract. Deploy the Cloudflare Worker and runner
together with `container_rollout=immediate`; Web has no ordering dependency.
Require managed-container smoke to report the exact new runner-bundle
fingerprint before accepting workout traffic, and confirm that the bundled CLI
exposes `workout exercise set-reps` and requires an exact workout id for every
workout mutation.

Existing workout records need no migration. Before the first new-field write,
the preceding runner bundle is a safe rollback. After that write, the compatible
runner is the rollback floor for the affected workspace because the preceding
strict parser rejects the new fields. Forward-fix on that bundle or newer rather
than rolling back below the floor. After convergence, exercise a controlled
finite workout through stored repetitions, terse final-set completion, automatic
closure, and a subsequent workout start. Monitor bounded hosted-runtime error
aggregates for strict workout parse failures and rejected workout CLI commands.

The repetition-rule recovery update uses `memberRepsPerSet: null` for an
explicit withdrawal; omission remains unestablished legacy state. Use the full
Worker-and-runner immediate rollout above. Existing member pinning and write
fences allow a previous warm runtime to keep its own workspace until normal
retirement; fresh allocation uses the promoted compatible bundle. Every reader
of a workspace must support null before that workspace emits a clear. The first
null write establishes its compatible-bundle rollback floor; do not send that
workspace back to an older image. A Worker-only release does not ship this fix.
The controlled workout check must also clear a rule, reread it, and confirm a
later completion without a count cannot recover the withdrawn number from saved
context.

## Public Goal Lineage Rollout

The public Goal guide release adds optional `commonsGoalRef` lineage to the
strict private Goal record and changes the bundled assistant CLI, prompt, skill
tree, and compact Health Commons artifact set. Deploy the Cloudflare Worker and
runner together with `container_rollout=immediate`. Require managed-container
smoke to report the exact new runner-bundle fingerprint, verify bundled
`commons goal list/show`, and create, read, update, and reread disposable
old-style and lineage-bearing Goals before publishing the Web Goals library.
The list proof reads one global count and one bounded sample from each of the
seven categories, then requires the category totals to reconcile exactly to the
global count of at least 250 Goals. Catalog or category size is independent of
the CLI's per-query result limit; full-entry validation remains a build and
packaging gate.
The smoke reports only a fixed proof count; private Goal content never leaves
its temporary smoke vault.

Existing Goals need no migration. Before the first lineage write, the preceding
runner is a safe rollback. After that write, the compatible runner is the hard
rollback floor for the affected workspace because the preceding strict core
parser rejects `commonsGoalRef`; its assistant context snapshot can omit the
Goal, and core Goal mutations fail until a compatible reader returns. Forward-
fix on this bundle or newer instead of rolling back below the floor. The public
Web pages and direct messaging handoff do not write private state and can be
rolled back independently. Monitor bounded hosted-runtime error aggregates for
`VAULT_INVALID_GOAL` and rejected Goal commands after convergence.

## Audience-Key Rollout

The first production deploy that can write assistant conversation keys with an
`audience:` segment must use `container_rollout=immediate`. Require the normal
managed-container smoke to report the new runner-bundle fingerprint before
processing user turns. New code can read and retire the legacy key format, but
an old runner cannot read audience-scoped keys and can recreate one shared
legacy session for direct and group traffic.

After the first audience-scoped key is written, the fingerprinted runner bundle
is a hard rollback floor: do not deploy or restore an older runner. The safe
rollback is a forward fix on that bundle or newer. Keep immediate rollout until
the fleet has converged, then remove the compatibility reader only after every
assistant index contains zero live conversation keys without an `audience:`
segment.

## Shutdown Checkpoint Handoff Rollout

Roll out the single-snapshot shutdown handoff in this order:

1. Deploy the Cloudflare Worker and runner bundle with
   `container_rollout=immediate`, then require managed-container smoke to report
   the new bundle fingerprint.
2. Deploy `apps/web` only after the runner fleet has converged.

The intermediate state is safe: the new runner still understands an old web
deployment's `foreground_pending` checkpoint response, and its payload-free
owner-release callback may receive a non-success response from old web without
changing completed work or retrying. After web deploys, a valid checkpoint may
return `conversationInputAhead` instead; a live default-mode runtime imports it,
while retention-only work or shutdown leaves it to durable mailbox/Temporal
reconciliation. An old
runner ignores the additive field, and durable mailbox lag plus the existing
owner horizon still recover the input; its old post-upload wake path may retain
the extra-snapshot latency until the runner converges. Both mixed-version states
are correctness-compatible, so either side may be rolled back independently
during this compatibility window. The recommended order minimizes exposure to
the old latency path.

The exact owner-release attempt pointer uses consumer-first rollout. Classify
the private Temporal worker as patch-introducing, deploy it through its
no-traffic direct-Current path, and prove the exact Build ID is Current with no
prior or Ramping reader eligible for the Task Queue. Only then deploy Web,
followed by Cloudflare/runner. During the compatibility window, Web maps old
bodyless callbacks without an attempt pointer to the existing facts-only
recheck. New Cloudflare code signs `runtimeAttemptId` and the optional
`immediateRecheckRequested` edge in one canonical query; old Web rejects that
query non-fatally, so Web must precede the producer.

Roll back or disable Cloudflare and Web before worker recovery. Once Web can
emit `runtime_owner_released`, never select the previous private Build ID until
both producers are disabled and all signal-bearing Workflow histories have
drained. Recover the consumer forward during that interval.

After all three deploys, confirm there is no extra metadata-only handoff
checkpoint for the same shutdown and actionable late input causes the exact
Temporal owner release to admit fresh reconciliation immediately.

## Assistant Ask Deployment

Assistant Ask adds paired mailbox kinds and a one-shot process inside the
existing runner container. It adds no Cloudflare binding, secret, Durable
Object state, second container, scheduler, or workflow. Web always produces
otherwise-authorized requests, so an old runner that cannot parse the mailbox
kinds is no longer a supported deployment target. The first compatible runner
bundle is the rollback floor while an Ask request or completion can remain in a
mailbox or restored workspace. Roll below it only after at least the full
ten-minute request lifetime and proof that pending Ask work has drained or
expired; prefer a forward fix if any imported item may remain.

For changes to the consumer contract, deploy the Worker and runner bundle with
`container_rollout=immediate`. Managed-container smoke must report the expected
runner-bundle fingerprint and prove the `murph-group-read` profile can read the
intended committed group context while writes, `.runtime/**`, `.codex/**`,
environment files, other roots, inherited shell secrets, and tool network fail
closed. Smoke one private-to-group ask while the group runtime is idle and one
while its foreground Murph is replying; neither may create group-visible
activity or delay the foreground reply.

The Ask admission advisory-lock correction is Web-only and does not require a
Cloudflare deploy. The optional failed-request correlation headers are additive:
old runners ignore them safely, while the runner bundle that surfaces its
bounded request id, allowlisted Prisma diagnostic code, and HTTP status requires
a Cloudflare deploy. Deploy
that diagnostic consumer with `container_rollout=immediate`, prove the new
runner-bundle fingerprint, then deploy Web so every newly failing Ask can return
the correlation metadata immediately. Either mixed version remains functionally
safe because Web does not require the runner to consume the header.

The private-to-group context-handoff exact-replay transport is a paired
Web/runner change. Deploy the Web replay validator first; old runners remain
safe but do not recover a lost successful handoff response. Then deploy the
Worker and runner bundle with `container_rollout=immediate`, require managed
container smoke to report the new bundle fingerprint, and exercise one
handoff whose first response body is lost so the byte-identical retry returns
the already accepted mailbox item. New runners against the preceding Web
version fail closed on that retry but do not provide the intended truthful
recovery, so this is not a supported steady state. Roll back the runner bundle
before Web; if Web must roll back first, treat handoff replay as degraded until
the runner rollback converges. No mailbox schema or record migration is needed.

## Phone-Call Result Deployment

A completed phone call delivers its result as a proactive
`assistant.notification.requested` message: Murph composes the result in its own
voice and must send every terminal success, failure, needs-user, and
not-completed outcome. A provider-less start without a stop fence publishes a
required not-completed result; when a stop fence already owns that provider-less
settlement, its independently deduped stop-settlement result is sufficient. A
safety-rejected provider call instead publishes a required `needs_user` result:
the call is no longer active, but its real-world outcome could not be safely
verified, so the member should confirm before repeating the request. Foreground
or workflow cleanup appends and signals that deterministic ordinary result
before terminal cleanup; notification failure leaves the row retryable. The
authenticated direct Linq or Telegram origin is
stored on the call row and resolved again at delivery; group calls continue to
use their existing thread-container route. A missing or revoked persisted route
keeps delivery retryable instead of falling back to another channel. This reuses
the existing notification wake path, so no new mailbox kind or runtime consumer
is introduced.

Apply the additive nullable `HostedPhoneCall.result_notification_channel`,
result-delivery state, and `HostedPhoneCall.stop_requested_at` migrations first.
Deploy Web next so it can accept, persist, resolve, reconcile, and notify those
fields. Finally deploy the
Cloudflare Worker and runner with `container_rollout=immediate` to expose status,
exact-stop, and result-channel-bound starts. New Web rejects channel-less new direct
starts from an old warm runner, while group starts and idempotent replay of an
existing legacy direct row remain compatible. Direct starts therefore fail
retryably during the Web-first window; keep that window short, replace warm
runners immediately, prove the new bundle fingerprint, and then run one Linq
and one Telegram direct-call canary. A runner-first window also fails closed
because old Web rejects the new strict start field.

The stop endpoint only records durable intent and wakes the reconciliation
workflow. That workflow alone owns Retell retrieve/stop and publishes a required
idempotent `phone-call-result:${callId}:stop-settled` notification when the call
is no longer active or no provider call exists. Its step timeout must remain
larger than Retell's four possible serial 15-second request budgets—provider
list, stop-status retrieve, conditional stop, and terminal-usage retrieve—plus
database, notification, and wake settlement time. The current budget is 90
seconds.

Once any non-null stop fence is written, compatible Web is a hard rollback
floor. A safe rollback below it requires disabling phone-call start, status, and
stop capabilities, immediately recycling or draining warm runners, and
retaining the compatible Web/reconciliation deployment until there are zero
unsettled stop fences and every settled fence has its deterministic settlement
mailbox item. After producer disablement and warm-runner drain, require this
read-only rollback check to return zero before restoring Web that would use
default-route fallback:

```sql
SELECT count(*) AS unresolved_result_bound_phone_calls
FROM hosted_phone_call AS call
WHERE call.result_notification_channel IS NOT NULL
  AND (
    (
      call.result_notification_channel = 'linq'
      AND NOT EXISTS (
        SELECT 1
        FROM hosted_mailbox_item AS item
        WHERE item.user_id = call.member_id
          AND item.dedupe_key =
            'assistant.notification.requested:phone-call-result:' || call.id
      )
    )
    OR (
      call.result_notification_channel = 'telegram'
      AND (
        call.result_delivery_status IS NULL
        OR call.result_delivery_status NOT IN ('delivered', 'ambiguous')
      )
    )
  );
```

Do not narrow this proof to active or analyzed rows. In particular, an ended
call with delayed analysis remains a rollback blocker because provider analysis
has no finite SLA. Materialize every ordinary deterministic result item under
compatible Web or use a forward fix. Keep the nullable columns; do not drop them
during rollback.

Direct Linq scheduled phone-call availability is an additive Web-first rollout.
Deploy Web so it recognizes the reserved scheduled-occurrence request-key
namespace, then deploy the Cloudflare runner bundle with
`container_rollout=immediate` so a warm old runner cannot consume a due
occurrence without exposing the phone tool.
There is no database migration or new wire field. A new runner against old Web
can place the first call, but a resident-session retry fails closed instead of
reconciling; brief drift still reuses the same occurrence key and cannot create
a second call. New Web remains compatible with old runners and attended calls.
After deploy, require the exact runner-bundle fingerprint and run one consented
private Linq scheduled-call canary that proves a single Web call row and
successful same-occurrence replay. A missed pre-deploy occurrence is rescheduled
explicitly; do not add replay or backfill machinery.

Scheduled email, Telegram, and group turns do not expose the phone tool. Direct
attended Linq and Telegram calls are origin-bound; scheduled calls remain direct
Linq only.

## Consented Group Disclosure Rollout

The group-to-member adapter reuses Assistant Ask and adds no Cloudflare binding,
secret, Durable Object state, scheduler, workflow, second container, or producer
flag. The first compatible runner bundle is the rollback floor while a consented
request or completion can remain in a Web mailbox, imported local pending item,
or committed workspace snapshot. Roll below that floor only after the full
ten-minute request lifetime has elapsed and pending work has drained or expired;
prefer a forward fix if an imported item may remain. Do not delete permission or
grant rows during rollback: they remain member-managed product truth and cannot
erase already shared answers.

After deployment, require managed-container smoke to report the new runner
bundle fingerprint and preserve the existing `murph-group-read` confinement
proof. Verify the outgoing reviewer starts with an empty runtime root and no
personal workspace, application tools, delivery route, inherited secrets, or
network. Smoke one exact permission-message Like by a current member, one
allowed ask whose bytes reach the originating group unchanged, one
out-of-permission denial, and one revoke followed by a rejected ask.

## Linq Participant-Context Rollout

The participant-addition hint uses an additive database column, an additive
conversation-wake field, and an optional field in the existing tolerant
mailbox-to-input sidecar. Roll it out in this order to preserve the one-shot
context through the mixed-version window:

1. Deploy the Cloudflare Worker and runner bundle with
   `container_rollout=immediate`, then require managed-container smoke to report
   the new runner-bundle fingerprint.
2. Apply the hosted-web database migration.
3. Deploy `apps/web` only after the runner fleet has converged.

Both mixed-version states remain correctness-compatible. New runners accept an
old web payload with no hint. Old runners ignore the optional sidecar field and
continue processing ordinary messages, but cannot render that one context hint
after a new web producer consumes it. Runner-first deployment avoids that
feature-only loss. Either side may otherwise roll back independently because
the strict persisted assistant-input schema is unchanged.

## Linq Affirmative-Reaction Rollout

The affirmative-reaction adapter transfers target authorship from a live Linq
message read to an optional wake marker plus exact same-route sent-outbox
attestation in the runner. Old Web with a marker-aware runner is safe; new Web
with an old runner is unsafe because the old tolerant parser drops the marker
and imports the synthetic reaction description as an ordinary message.

Roll out the first marker-aware release in this order:

1. Deploy the Cloudflare Worker and runner bundle with
   `container_rollout=immediate`. Require the predeploy parser/importer tests
   for that exact commit and managed-container smoke reporting its runner-bundle
   fingerprint before processing the new wake shape.
2. Deploy `apps/web` only after the runner fleet has converged.
3. Smoke an affirmative reaction to an exact Murph delivery in both a private
   and group chat, then verify that a reaction to a participant-authored target
   is terminally suppressed before model execution.

Once Web can emit a synthetic affirmative-reaction wake, that marker-aware
runner bundle is a rollback floor while any such mailbox item or imported input
can remain. Do not independently restore an older runner; roll Web back first,
prove no synthetic reaction work remains, and otherwise use a forward fix on
the marker-aware bundle or newer. Existing runner fingerprint admission rejects
stale warm containers, but it does not make an old deployed parser compatible.

## Linq Provider-Claim Protocol

Every Linq provider entry uses one Web-owned authorization and atomic dispatch
claim immediately before the provider request. A separate authority-only
preflight is limited to proactive home-route fallback and approved vault-file
delivery, where Web may resolve or validate the concrete target before media
work. Anchored replies, reactions, and voice memos do not make that redundant
round trip.

Every engagement request must state `authorityCheckOnly` explicitly. `true`
performs only the bounded preflight and never claims provider dispatch. `false`
is the final provider boundary, requires an explicit idempotency key, and must
return the additive `providerDispatchClaimed` marker before the runner enters
the provider. Web no longer derives authority or provider-dispatch identity
from the retired `currentInbound` request proof.

The Cloudflare Worker and runner rollback floor for this protocol is #627 or
newer. Do not deploy or restore an older runner after the Web hard cut; there is
no supported old-runner/new-Web compatibility window. Immediate rollout is not
required for ordinary later deploys because current runners already use this
shape and per-invocation fingerprint admission replaces stale warm shells.
After deployment, smoke one authority-only current-home resolution, one final
provider claim, and one Linq group-thread turn, then confirm the thread
container owns model execution and provider delivery.

New runners may send an optional `lineLookupKey` solely for post-send
line-health attribution; old Web ignores it, and new Web retains its existing
fallback when an older supported runner omits it.

### Canonical Linq Send-Route Runtime Floor

The Web engagement response returns the complete ephemeral `resolvedRoute` as
its sole route authority. Current Cloudflare and runner code requires that
field, uses it as the only provider target/recipient/sender/directness source,
and reasserts the exact value before capability lookup and provider dispatch.
There is no database migration or persisted runtime-state floor.

The supported skew is one-way: pre-cleanup Web, which returns `resolvedRoute`
plus ignored legacy fields, works with the current runtime; cleanup Web, which
returns only `resolvedRoute`, also works with the current runtime. Cleanup Web
does not support a pre-canonical runtime because that runtime does not read the
route authority.

For this cleanup, deploy Cloudflare and the runner bundle first with
`container_rollout=immediate`, prove the canonical reader fleet has converged,
and wait one full 60-second signed-callback skew after the last older container
is gone before deploying Web. That drain also prevents the retired
guard-only provider-start telemetry shape from reaching the cleanup Web parser.
After Web is live, the canonical reader is the hard runtime rollback floor.
Web may roll back only to a build that still emits complete `resolvedRoute`;
never roll Cloudflare or the runner below the canonical reader while cleanup
Web is live. Prefer a compatible forward fix.

After rollout, prove one authorized private scheduled native card, one ordinary
direct reply, one group reply, and one private Assistant Ask continuation.
Confirm no canonical-route protocol-unavailable or route-mismatch error appears
for those controlled sends, and confirm provider-start telemetry contains no
guard-only event from an older runtime.

## Group Usage Projection Privacy and Monthly Sponsorship Rollout

The current group-tool `read_usage` response is
`{fundingNeeded,fundingUrl,includedUsageUsedPercent}`. The parser requires and
preserves the bounded included-usage aggregate on that current successful shape
and remains strict about unknown or private fields. It rejects the newer
funding-only shape instead of retaining a field-specific rollout compatibility
path. The existing sponsorship-era response branches remain legacy-facing only.

1. Deploy the Cloudflare Worker and runner bundle first with
   `container_rollout=immediate`. Require managed-container smoke to report the
   new bundle fingerprint and drain older warm runners. The compatible runtime
   accepts the current response, strips the immediately preceding optional
   `sponsorshipStatus` field, and still accepts
   the older `{capacityState,fundingUrl,periodEnd,remainingPercent?}` response.
   It derives only whether funding is needed from that oldest shape and
   discards period, percentage, and funding-setup fields.
2. Apply the additive capped-sponsorship migration, then deploy the compatible
   Web release. Confirm both the migration and new Web have converged before
   enabling monthly authorization creation or automatic refill admission.
3. Smoke group reads with and without an active automatic sponsor and confirm
   the runtime learns only funding urgency, the first-party capability, and the
   bounded included-usage aggregate. Funding setup and other quantitative
   fields must not reappear.

The `includedUsageUsedPercent` producer, strict reader, and assistant policy
ship as one product change. There is no strip-only reader phase or rollout-only
feature flag. A mixed-version Web/runner window may temporarily make the strict
read fail; that availability tradeoff is accepted. Deploy Web and Cloudflare as
close together as practical, require managed-container smoke to prove the new
runner fingerprint, then run a controlled explicit group usage-status question.
Roll back both sides to a schema-compatible pair if rollback is required.

The first monthly authorization is the old-Web rollback floor. The preceding
Web reconciliation code cannot activate that authorization, so after the first
one is created, do not restore the old Web producer and do not roll
Cloudflare/runner below the dual-reader bundle. Recover with a forward fix on
that schema and compatible Web/runtime bundle. Before the first authorization,
Web may be rolled back only while monthly creation and refill admission remain
disabled and the additive schema is retained.

The legacy-shape reader branches exist only for their bounded cutover windows.
Remove them after
old Web is neither routable nor rollback-eligible, all pre-reader warm runners
have drained, and production evidence shows no preceding-shape responses. This
is a narrow read-side seam, not a permanent rollout framework, and it must never
restore legacy remaining percentages, period boundaries, or other quantitative
accounting to runtime or assistant policy outside the reviewed included-usage
aggregate.

The current projection separates urgency from capability: `fundingNeeded`
controls assistant-initiated depletion messaging, while a non-null `fundingUrl`
may be used after an explicit funding request at any capacity. Deploy the
Cloudflare runner bundle first, then Web: the new runtime safely strips the old
producer's sponsorship field, while an old runtime rejects the new reduced
shape. After both deployments, smoke a low room with automatic refill headroom
or a pending refill and confirm Murph does not start a funding thread. Include
an already-bound current-period payment on a paused authorization. Then
smoke a low room with no automatic recovery and confirm Murph gives the ordinary
link-free warning without payment-setup, payer, cap, amount, balance, or refill
detail. Exhaust a room in each funding setup and confirm both receive the same
deterministic neutral pause contract plus the first-party link, with no
immediate-restoration promise or payer pressure. Opening the link must still
preserve the single-automatic-sponsor invariant and show the payment options
appropriate to the authenticated payer. Also smoke an explicit funding request
in a healthy room and confirm Murph returns the first-party link without
claiming the room needs funding. Finally, make mandatory-link projection fail
before a denied-gate attempt, confirm no Linq or Telegram claim/provider send is
made with linkless copy, restore the projection, and confirm the same capacity
epoch sends the validated linked notice.

## Thread Usage Crossing Notice Rollout

The assistant runtime usage-record request has an additive, optional Linq group
delivery target. Deploy the Cloudflare Worker and runner bundle first with
`container_rollout=immediate`, then require managed-container smoke to report
the new bundle fingerprint before deploying `apps/web`. An old web deployment
ignores the additive target and keeps the next-inbound thread notice. A new web
deployment receiving an old or ambiguous request refuses personal-home fallback
for `thread_usage_limit_reached`, so the opposite skew is also safe but may
defer the notice until the next inbound.

After both deploys, send one group-thread turn that crosses a test allowance and
confirm the neutral thread notice replies in that same thread, the usage period
is claimed once, and no `home_route_missing` crossing warning is emitted.

## Usage-Notice Provider-Claim Rollout

Denied Telegram and email replies use versioned Worker routes plus a
signed provider-entry callback to Web. Keep the feature-level Web-first order:

1. Deploy `apps/web`. Until the Worker deploys, the new versioned control route
   returns not-found before provider dispatch and the prepared event claim
   remains retryable.
2. Deploy the Cloudflare Worker. It must persist the exact prepared-attempt
   fence through the signed Web callback immediately before the provider fetch
   or email binding send, and abort provider delivery when that callback fails.

The opposite mixed version is also correctness-safe: an old Web deployment
uses the removed legacy route, and the new Worker rejects it before provider
dispatch. Both mixed states can delay a deterministic denied reply, but neither
can silently send without the matching fence or blindly retry an ambiguous
provider call. After both deploys, exercise one denied reply on each enabled
channel and confirm the prepared row advances at provider entry.

## One-Time Cloudflare Setup

Before the first deploy:

1. Create the Worker service and the canonical runtime and preview R2 buckets.
2. Apply `apps/cloudflare/r2-bundles-lifecycle.json` to the real bundles buckets, or run the normal worker deploy path, which reapplies it before deploying the Worker.
3. Decide the public Worker URL, either `*.workers.dev` or a custom domain.

The rendered and checked-in Wrangler configs both declare the code-owned
`HOSTED_STANDBY_ANALYTICS` Analytics Engine binding with its
`murph_hosted_standby_inventory` dataset. Analytics Engine creates the dataset
on its first write, so the binding adds no GitHub environment variable,
secret, or separate private-workflow mapping.

The checked-in lifecycle file contains four narrow backstops. Raw hosted-email blobs and their encrypted recovery refs under `hosted-email/messages/` become deletion-eligible after 24 hours. Application-encrypted Linq avatar-ingress objects under `hosted-private-media/images/` also become deletion-eligible after 24 hours. Retries reuse the deterministic object and cap capability expiry at that object's original lifecycle boundary; at or after the boundary, the mutation-locked `UserRunner` replaces the same deterministic key before returning another bounded capability. Residual application-encrypted recordings from the retired Environment feature under `hosted-environment-voice/audio/` remain deletion-eligible after 24 hours. Account deletion continues to delete each member prefix. Keep this lifecycle rule and the account-deletion prefix until both production and preview buckets have been verified empty; lifecycle deletion is asynchronous. Encrypted automatic meal-photo staging under `hosted-meal-photos/images/` becomes deletion-eligible after 31 days, one day beyond canonical mailbox recovery retention; successful imports still delete those objects immediately after checkpoint. R2 deletes eligible objects asynchronously. The rest of the encrypted objects in `BUNDLES` remain owner-cleaned or durable by design.

## Required GitHub Environment Vars

Set these in the selected GitHub environment as vars:

- `CF_WORKER_NAME`
- `CF_BUNDLES_BUCKET`
- `CF_BUNDLES_PREVIEW_BUCKET`
- `CF_PUBLIC_BASE_URL`
- `HOSTED_WEB_BASE_URL`
- `HOSTED_WEB_PRODUCTION_BASE_URL`
- `HOSTED_EXECUTION_VERCEL_OIDC_TEAM_SLUG`
- `HOSTED_EXECUTION_VERCEL_OIDC_PROJECT_NAME`
- `HOSTED_DATABASE_ALERT_ENABLED=1` (production only; it must be unset for
  preview and development)
- `HOSTED_DATABASE_ALERT_PLANETSCALE_BRANCH_ID`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_BRANCH_NAME`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_DATABASE_NAME`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_ORGANIZATION`
- `HOSTED_R2_PRESIGN_ACCOUNT_ID`
- `HOSTED_R2_PRESIGN_BUCKET_NAME`

`MURPH_NATIVE_SLEEP_CARD_MEMBER_IDS` is an optional Worker-only comma-separated list of compatible native sleep-card member IDs (no default). Map `${{ vars.MURPH_NATIVE_SLEEP_CARD_MEMBER_IDS }}` from the selected GitHub `production` Environment in the private deploy job's environment, like the other ordinary optional variables (the private contract check requires job-level mapping for any variable outside its step-scoped sets). Only the derived per-member boolean enters runner jobs.

`MURPH_ANDROID_APP_ENABLED` is an optional, fail-closed rollout variable. Leave
it unset until the public Android app and the compatible Web, Worker, and runner
code are deployed. Private `cobuildwithus/murph-cloud` must map the raw value in
`.github/workflows/deploy-cloudflare-hosted.yml`, on the existing
`Prepare deploy artifacts` step's `env`, from
`${{ vars.MURPH_ANDROID_APP_ENABLED }}` after the `deploy` job selects the
`preview` or `production` GitHub Environment name from its workflow input. A
job-level `env` mapping is invalid because selected Environment variables are
available only after the job starts.
`production` is the current protected environment, while the absent preview
value stays fail-closed. Adding either Environment value is inert until this
private mapping has landed.

To activate, set the exact value `1` in both the matching Vercel Web environment
and the selected Cloudflare `preview` or `production` GitHub Environment. Deploy
Web, then deploy Cloudflare with `container_rollout=immediate`. Confirm that the
generated Wrangler config and deployed Worker binding contain canonical `1`,
the new runner fingerprint is active, and a direct-assistant turn includes the
Android Play guidance before checking the Connect Devices card. Disable by
clearing both values and redeploying both sides; confirm that the generated
Wrangler config, deployed binding, assistant guidance, and card no longer expose
the Android journey. A missing value—or any value other than exact `1`—keeps it
hidden.

`CF_PUBLIC_BASE_URL` is a required non-secret Worker variable as well as the standard deploy-and-smoke target. Private-media capability creation uses that exact deployment origin, and hosted Web validates capabilities against its matching `HOSTED_EXECUTION_CONTROL_URL` origin. Production preflight pins both sides to `https://murph-hosted.cobuildwithus.workers.dev`; preview uses its isolated staging Worker origin and must reject production-origin capabilities. Change the production pin and deploy invariant together before moving the production origin. Runner internal-host requests use Cloudflare Container outbound interception instead of a public Worker callback route.
`HOSTED_R2_PRESIGN_ACCOUNT_ID` must match `CLOUDFLARE_ACCOUNT_ID`, and `HOSTED_R2_PRESIGN_BUCKET_NAME` must match `CF_BUNDLES_BUCKET`; direct-R2 workspace snapshots upload and restore through presigned URLs and are verified through the canonical Worker R2 binding. Deploy preflight requires the canonical runtime and preview buckets to be ENAM Standard. Any Worker release that references the retired OC binding or fallback is below the physical-retirement rollback floor and must not be restored. Local S3-compatible endpoint flags are hosted-local only and must not be set for deploys.

For production deploys, `HOSTED_WEB_BASE_URL` must exactly match the normalized
origin in `HOSTED_WEB_PRODUCTION_BASE_URL`; production preflight also rejects
HTTP, localhost, `host.docker.internal`, loopback, preview/development, and
private-network Worker and hosted web origins, including DNS names
that resolve to private-network addresses. When
`DEVICE_SYNC_PUBLIC_BASE_URL` is set, it may include a callback path but its
hostname must match `HOSTED_WEB_BASE_URL`; a separate callback host cannot
receive the host-only hosted app-session and callback-proof cookies. Cloudflare
preflight owns this explicit-override comparison only. When the override is
unset, hosted Web build validation derives the effective callback from
`HOSTED_ONBOARDING_PUBLIC_BASE_URL`, `HOSTED_WEB_BASE_URL`, then the Vercel
production fallback and rejects a split host; Cloudflare does not claim to
derive that Web-owned value.
The single member-scoped computer-use profile change is a greenfield hard cut,
not an old-Web/old-Worker compatibility rollout. Keep hosted computer-use
traffic paused during the Web/Worker skew window and finish the Worker deploy
immediately after the hosted web deploy.
Normal deploy smoke targets the public Worker banner and health endpoints after deploy, pins those requests to the newly deployed Worker version, and proves that version reports the rendered standby mode. It then runs managed-container smoke for both gradual and immediate rollouts: `deploy:smoke` signs `/internal/deploy/container-smoke`, starts the Cloudflare-managed runner container, compares the reported runner-bundle fingerprint with the freshly rendered `.deploy/runner-bundle` manifest before asserting current response fields, and verifies the deployed assistant CLI surface contract still includes detailed hot-path schemas for onboarding saves and device setup. A pre-rollout bundle remains retryable even when its older smoke response omits newly added fields. The Codex shell diagnostic has its own 60-second Worker-to-container budget, separate from the ordinary 20-second member-runtime readiness budget and long enough to cover the container-side 45-second app-server limit. When the workflow runs with `container_rollout=immediate`, managed-container smoke also runs the direct-R2 upload check.

The Worker also enforces that fingerprint contract on the normal user path. Before a warm or newly started runner receives a workspace invocation, its `/health` response must report the bundle and source fingerprints embedded in the generated Worker config. A stale warm shell is destroyed and restarted. Direct cold readiness may destroy and replace one stale bundle/source image inside the same lifecycle operation, using only the original caller deadline; the replacement must pass the exact architecture and fingerprint checks. A second mismatch, any other readiness failure, unsettled cleanup, an expired deadline, or changed container ownership still fails closed without receiving user work. Post-deploy smoke remains the rollout proof, while per-invocation admission prevents the window between a direct Worker deploy and that smoke from serving work through an old runner.

The Worker pins and locally patches `@cloudflare/containers` so the
pristine-inventory, direct cold-start, and deploy-smoke paths time out one TCP
readiness request after 1.5 seconds while the existing total startup deadline,
health validation, lifecycle hooks, and failure cleanup remain unchanged. The
helper's implicit `containerFetch()` auto-start fallback retains the upstream
five-second default. This is a Worker-only dependency change with no runner
image, schema, or persisted-data migration. Before widening traffic, compare
30–50 alternating fresh starts for the prior and candidate Worker versions.
Require at least a 2-second p50 improvement, no new startup-failure category or
increase in failed starts, and a candidate p95 no more than one second slower
than the prior version. A rollback must also preserve the unified-fleet
identity compatibility floor described in the migration section.

Before replacing the member-serving runner, protected production deploy CI runs the candidate image’s native Codex against OpenAI on standard and Priority for each selectable model (non-Flex only, so upstream best-effort Flex capacity outages do not block deploys). The first production image deploy of a UTC day runs all 8 paid non-Flex turns. During that day the protected publisher can reuse a full proof from the live Worker. Inside the isolated candidate, the same Codex binary, catalog, arguments and smoke configuration still serialize all 10 requests—including Flex for GPT-6.1 Sol and Terra—against a loopback endpoint. The comparison includes tools, schemas, models, tiers, options and the synthetic image. The capture produces a digest and never counts as a provider turn. A matching candidate still runs a real image- and web-enabled Standard Luna turn before member rollout. Changed requests, CLI or transport inputs, a changed credential or workflow revision, an expired proof, and unavailable evidence require the full matrix. Priority probes use a short synthetic instruction file and the complete tool catalog. Only successful admission reaches the promotion that records the proof. Worker-only deploys retain that proof and run a live serving check. Scheduled Sol and Astra jobs use GPT-6.1 Sol. Scheduled Terra and Luna jobs use GPT-6.1 Terra. This routing applies only to Flex attempts. Stored preferences and standard retry targets retain the selected product model. Each includes the native `web.run` tool. Standard requests also carry a synthetic 64×64 image. Astra uses the enabled catalog. The Worker grants one request for the expected model and tier and checks the outbound payload before injecting its key. The signed artifact request names the expected Worker version. An edge on another version returns a retry before starting probes. CI also checks the version on the artifact response before accepting any receipts. Promotion requires a complete set of candidate receipts and the expected reply for each request. A rejected request stops image replacement while the previous member runner continues serving behind the compatibility Worker. A provisioning retry may repeat the probes. The optional post-rollout Luna check is controlled separately by `HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN`. Routine PR CI uses a loopback Responses server.

## Native prompt-cache retention

The runner's separate prompt-cache patch sends `prompt_cache_options.ttl = "12h"`
only for opted-in session conversation reply turns on supported managed-key
models. The label is per turn, so tool continuations, the closing call after
`finish_without_reply`, and same-thread reconsideration retain twelve hours.
Scheduled (`automation-cron`), notification, operator, recap, idle and in-turn
compaction, and unrecognized turns omit the option and use the provider's
thirty-minute default. Implicit caching, native cache keys, and thread identity
remain unchanged.

The existing Web and TypeScript readers already preserve and price the native
twelve-hour write subset; Web needs no change for this rollout. Build the patched
runner base, then deploy the runner application with its TypeScript opt-in and
both native patches. During mixed versions, an old native binary ignores the
label and an old application omits it; both retain provider-default behavior.
Rollback to the previous runner is compatible with the existing usage readers.
After deploy, confirm the deployed image fingerprint and compare bounded usage
aggregates: fresh reply rows with twelve-hour writes should carry
`rawUsageJson.cacheWrite12hInputTokens` within aggregate `cacheWriteTokens`;
cron rows should have no twelve-hour subset. Cache-hit-only reply rows may have
no writes. No historical repricing or migration is needed. A thirty-minute request can read
a twelve-hour prefix, while a twelve-hour request rewrites a thirty-minute
prefix; compaction replaces that prefix.
See the [OpenAI cache lifetime contract](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime).

## OpenAI-only inference cutover

Retiring alternative inference requires a coordinated Web, Worker, and runner
cutover. Use the protected native release flow consumer first; there is no
supported fleet-wide admission pause. Before starting, confirm no member still
selects a retired provider or custom connection and no runtime owner carries a
custom inference envelope. Resolve any such state before this sequence.

1. Hold the exact candidate's Web production admission and automatic contract
   migration workflow. Keep the current Web serving while the runtime changes.
   A cancelled admission run must be rerun in full after runtime convergence;
   never manually publish a successful admission status or promote around it.
2. Deploy the compatibility Worker and runner through private Murph Cloud, with
   the full image rollout and live model smoke enabled. During native replacement,
   the Worker emits the fixed `assistantProvider: "openai"` mailbox field for old
   runners. New configuration readers accept and discard old Web's `provider`
   and `availableProviders` response fields; update requests remain OpenAI-only.
3. Require the final Worker at 100%, matching runner fingerprints, the exact
   target native image/configuration and completed rollouts, successful serving
   smoke, and the protected deployment's `release_converged` receipt. A successful
   upload, an idle owner count, or the `immediate` rollout setting alone does not
   prove that old runners are gone.
4. Rerun the exact current-main Web admission workflow in full. Let managed
   Vercel promotion finish and verify all production aliases serve that SHA.
5. Restore the contract migration workflow and dispatch it against the verified
   ready deployment. Its alias checks and timed Web function drain complement
   the already-proven native convergence; they do not replace it.

Verify ordinary OpenAI replies through the protected live smoke/canary. Preserve
the usage-blocked delivery regression proving the outbox phase can run while
metered egress stays denied; do not describe an ordinary live canary as live
proof of that separate condition. Remove the two legacy-facing wire bridges
only after old Web and runner readers have drained and their rollback window
has closed. Neither bridge restores alternative inference support.

Apply destructive database cleanup only after no old Web or runtime readers
remain. Historical immutable usage rows keep their recorded pricing. Remove
retired provider secrets from deployment environments after the old consumers
are gone. A rollback to an older contract requires a separately reviewed
compatible database and complete Web/Worker/runner release; reverting a single
component after cleanup is unsupported.

Once the OpenAI-only Worker and runner consumers have converged, retire
`VENICE_API_KEY` and `VERCEL_AI_API_KEY` through the existing protected Murph
Cloud deployment. The ordinary Wrangler upload uses the canonical generated
config and existing secret payload. If its binding inventory still contains a
retired name, the existing deployment owner makes one native merge PATCH that
nulls every name in `RETIRED_WORKER_SECRET_NAMES` and carries the deployment's
message/tag. This follows the [official Wrangler version-secret owner](https://github.com/cloudflare/workers-sdk/blob/c82d96ba63a3b343b520e781a070889251868d9a/packages/wrangler/src/versions/secrets/index.ts#L74-L112):
`PATCH /accounts/{accountId}/workers/workers/{name}/versions/latest` with
`Content-Type: application/merge-patch+json`. Cloudflare preserves the remaining
version code and configuration; the deploy helper does not reconstruct them or
write temporary Wrangler configs. A clean uploaded inventory skips the patch.

The same retirement set removes unused search/image bindings (`BRAVE_API_KEY`,
`EXA_API_KEY`, `CLOUDFLARE_IMAGES_API_KEY`), direct Garmin/Oura/Strava/WHOOP
client IDs and secrets, `STRAVA_WEBHOOK_SIGNING_SECRET`, the former
`HOSTED_AI_USAGE_GATE_ALLOW_SIGNING_KEY_ID`/`HOSTED_AI_USAGE_GATE_ALLOW_SIGNING_SECRET`,
`HOSTED_EXECUTION_AUTOMATION_RECIPIENT_PUBLIC_JWK`,
`HOSTED_EXECUTION_RECOVERY_RECIPIENT_PUBLIC_JWK`,
`HOSTED_EXECUTION_SMALL_RUNNER_MEMBER_SHA256`, and
`HOSTED_PROVIDER_EGRESS_CREDENTIAL_SIGNING_SECRET`. The egress signing key has
no runtime reader and is no longer a preflight or local harness requirement.

Merge this public contract before removing the matching Murph Cloud workflow
inputs. The renderer only emits names in the selected public required/optional
sets, so old private inputs are inert with this contract. The reverse order
fails the old public required-secret contract. After the private change, select
a public commit containing this retirement when deploying; older public commits
are incompatible. Remove the unused GitHub entries only after the workflows
stop supplying them. No new configuration is required.

Keep `DEVICE_SYNC_SECRET`, `HOSTED_EXECUTION_AUTOMATION_RECIPIENT_PRIVATE_JWK`,
and `HOSTED_EXECUTION_PLATFORM_ENVELOPE_KEY`; retained-data safety for the legacy
private envelope keys is unproven. Worker binding retirement does not revoke
provider credentials. `scripts/upload-design-proof-image.ts` and the exercise
image uploader still use their own `CLOUDFLARE_IMAGES_API_KEY`; preserve those
credentials and the active `CLOUDFLARE_IMAGES_SIGNING_KEY` mapping.

The [raw versions API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/list/)
returns newest first, including inactive uploads. Before upload, latest must be
the original live version for staging or the verified stage for final promotion.
After upload, the newest pair must be uploaded/source. If the list still shows
the exact pre-upload snapshot, the workflow briefly polls the read until that
pair appears. An unexpected version or predecessor stops deployment immediately.
Polling never repeats the upload. Once version history confirms the uploaded or
patched version ID, if Cloudflare's single-version read transiently returns
HTTP 404 with error code `100146`, the workflow polls that read for up to 30
seconds before failing; any other status, error code, or timeout stops
deployment without activation, while existing live and recovery version reads
remain fail-fast. Immediately before a secret patch, latest must still be that
upload; afterwards the pair must be patched/uploaded, polling briefly if the
list still shows the exact pre-patch snapshot. A required patch must return a
distinct nonempty version ID.
The final complete secret name/type inventory must match the original baseline
plus synchronized rotations, excluding only the retired names. Canonical required
secrets must remain present in that expected inventory. The verified final ID
feeds existing native rollout, smoke, activation and release-receipt owners.

This path relies on the protected deployment owner's serialized workflow.
The metadata checks detect source drift; they are not atomic compare-and-swap
and do not lock out dashboard or other API writers. An unknown inactive latest
version stops deployment and requires operational resolution; retries must not
silently adopt it. A failed upload or patch check can leave an inactive version
but does not authorize activation. Existing live identity guards remain required.
Local serialization and mocked API tests do not replace protected external
acceptance. Run cleanup through this deployment owner without separate local
secret deletion or promotion.

When an operator has identified their trusted, never-activated failed upload,
the protected deployment may explicitly use it as the secret source for a fresh
upload with a gradual, immediate, or worker-only rollout. Set both
`HOSTED_EXECUTION_RECOVERY_VERSION_ID` (the complete UUID) and `HOSTED_EXECUTION_RECOVERY_VERSION_TAG` (its exact tag), together with
synchronized secret inclusion. Select gradual or immediate to ship runner changes;
worker-only still retains the serving images. No version deletion is needed.
Both recovery inputs empty means ordinary deployment; partial, padded or malformed
values fail closed. Forward these inputs only to the protected apply step.

For two consecutive failed uploads, enter two comma-separated UUIDs and two
comma-separated tags in the same fields, newest first and without surrounding
spaces. Both uploads must be explicitly trusted. Recovery checks the full
newest/older/live sequence twice and verifies each inactive version against the
serving inventory and deployment time. After a fresh upload the three newest
versions must be fresh/newest/older. An extra unrecognized upload stops the
release. Single-upload recovery continues to accept an exact tag containing commas.

Single-upload recovery requires one live version serving 100%, a distinct named inactive version
with the exact tag and complete live secret name/type inventory, and the raw
latest pair inactive/live. Its creation time must be strictly after the current
deployment's creation time, proving it has never been activated; missing timestamps
fail closed. Previously deployed versions require the staged-rollback proof below. The pair is checked before image/lifecycle preparation
and again immediately before upload. The original live metadata still owns all
runner preparation and final expected-secret calculations. Only the fresh upload's
inheritance source changes; its history pair must be fresh/inactive. Full runner
rollouts then use the ordinary fresh promotion/stage pair, not the recovery/live
pair. All native PATCH, inventory, live identity, smoke and activation gates
remain required.
Only the newly verified version can appear in the deployment receipt or activation.

For an operator rollback from rejected in-place compatibility stages, use the
same explicit IDs and tags. The protected publisher verifies the full 100%
deployment sequence from the stable version through the named stages and back
to stable. All stages must describe the same rejected candidate and the same
active and previous releases. Before activation, Cloudflare must rebind every
retained, unsynchronized secret from the exact live version. Synchronized values
come from the protected payload. A changed history or failed patch stops activation.

The operator must establish that the named upload is their trusted failed attempt.
Matching names/types cannot prove opaque secret values are equal, and no secret
values are fetched for this check. The current synchronized payload applies its
rotations; optional inherited secrets remain subject to that explicit trust.
This is not automatic discovery, retry or activation of the old candidate.
After these changes reach both protected main branches, dispatch the private
deployment again with the selected UUID/tag, `deploy_worker=true`,
`sync_worker_secrets=true`, and the required rollout mode. A rerun without recovery
inputs still rejects an inactive latest version. A dispatch resolves public main
anew; rerunning an older workflow does not acquire updated workflow policy.
Further drift or another failed upload requires a new deliberate selection;
protected serialization remains necessary, with no atomic CAS guarantee.

## Required GitHub Environment Secrets

Set these in the selected GitHub environment as secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_IMAGES_SIGNING_KEY`
- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK`
- `HOSTED_DATABASE_ALERT_LINQ_CHAT_ID`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_SERVICE_TOKEN`
- `HOSTED_DATABASE_ALERT_PLANETSCALE_SERVICE_TOKEN_ID`
- `HOSTED_LOG_FINGERPRINT_SECRET`
- `HOSTED_R2_PRESIGN_ACCESS_KEY_ID`
- `HOSTED_R2_PRESIGN_SECRET_ACCESS_KEY`
- `HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK`
- `LINQ_API_TOKEN`
- `MURPH_DATA_API_KEY`
- `OPENAI_API_KEY`

`CLOUDFLARE_API_TOKEN` must include account-scoped Workers Queues write access
so deploy automation can create/update the producer, consumer, and DLQ binding.

The protected GitHub Environment may also hold the optional
`HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON` secret. Deploy
automation forwards it to the Worker secret store without exposing it to the
runner. Its entries are compatibility material only; the required
`HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK` remains the active private
key.

The callback-signing key remains part of the required worker secret surface because Cloudflare reads mailbox items, side inputs, workspace checkpoints, and runtime logs through the signed hosted-web boundary. It is no longer documented as a broad lifecycle or correctness callback seam.
The versioned Temporal worker must not register pollers until both signed,
uncached owner checks succeed: Web at
`/api/internal/hosted-orchestration/temporal-worker/binding-admission` and this
Worker at `/internal/temporal-worker/binding-admission`. Deploy Web and
Cloudflare first, configure the two exact production URLs on both inactive
Render colors, then allow the private exact-SHA blue/green controller to ramp.
Rollback the Temporal candidate before either owner route; keep both owner
routes through the whole retained-color rollback window.
The optional read-only Labs port uses that existing signed callback and adds no
Cloudflare secret or provider credential. `JUNCTION_API_KEY` for Labs remains in
hosted Web; the Worker and runner carry only the normalized semantic
request/response. Deploy the compatible Web route and credential first, then
Cloudflare/runtime. Roll back Cloudflare/runtime first so deploy skew fails
closed as Labs unavailable instead of calling a removed Web route.

The Cloudflare automation private JWK is only used to unwrap the `cloudflare-automation-secret` recipient on signed ingress/runtime domain-root envelopes returned by hosted web.
`OPENAI_API_KEY` is required by the standard Worker deploy preflight because the hosted assistant provider path expects Worker-owned OpenAI egress interception. The runner container still receives only an injected-credential placeholder; the raw key stays in the Worker.
`HOSTED_LOG_FINGERPRINT_SECRET` is required so prompt-cache diagnostics can emit stable, Worker-owned request fingerprints without logging prompts, messages, request bodies, headers, or raw identifiers. It must stay out of hosted runtime env.
`MURPH_DATA_API_KEY` is required so the Worker can authorize the internal `murph-data-api.worker` product label lookup endpoints (`/api/foods` and `/api/supplements`) without exposing the key to the runner. Hosted web must have `MURPH_LABELS_DB_URL` before serving either route; `MURPH_SUPPLEMENT_DB_URL` is not a runtime fallback.
Hosted message images do not use Cloudflare Images. The runner stores generated bytes as canonical vault captures and final delivery uses Linq attachments or Telegram multipart upload. Linq group avatars remain available through the narrow `results.worker/private-image-urls` boundary: the Worker passes only validated bytes and MIME type to the existing per-user `UserRunner`, which serializes the write-fence check and deterministic application-encrypted R2 staging with account deletion, then returns an opaque at-most-one-day capability on the current deployment's exact `CF_PUBLIC_BASE_URL` origin for the immediate avatar mutation. Hosted Web accepts that capability only when its origin matches `HOSTED_EXECUTION_CONTROL_URL`; production and preview therefore reject one another's capabilities while the isolated preview Worker, R2 bucket, secret, and Web boundary complete the same journey. The capability hides the member id, R2 key, storage namespace, and image hash. Its only accepted path ends in `group-avatar.<ext>`, with the extension derived from the verified MIME type; the public GET/HEAD route decrypts and verifies the object, rejects an extension/MIME mismatch, returns matching successful content headers with no HEAD body, and responds with `private, no-store`. A retry reuses the deterministic object only while its original lifecycle window remains and cannot extend capability validity past that boundary; at or after the boundary, the mutation-locked `UserRunner` replaces the same key before returning another capability. Account deletion makes the existing bounded Cloudflare cleanup attempt before acknowledging completion and synchronously sweeps the member prefix when that attempt succeeds; its encrypted receipt and retention cron retain retry ownership on timeout or provider failure. The R2 lifecycle makes any remaining object eligible for asynchronous deletion after 24 hours rather than guaranteeing physical deletion by that age. Neither cleanup path relies on Linq fetch timing. `HOSTED_PRIVATE_MEDIA_CAPABILITY_SECRET` is Worker-only, must contain at least 32 characters, and must not enter runner env. The protected deploy workflow maps the existing GitHub Environment secret named `CLOUDFLARE_IMAGES_SIGNING_KEY` into that Worker variable; the environment name grants no Cloudflare Images delivery compatibility.

## Optional Vars

Core execution tuning:

- `CF_COMPATIBILITY_DATE` defaults to `2026-03-27`
- `CF_CONTAINER_INSTANCE_TYPE` defaults to `{"vcpu":2,"memory_mib":6144,"disk_mb":6000}`. This restores the two-vCPU production shape after measured cold-start and same-size workspace-restore regressions on the smaller allocation. The post-completion conversation idle lease remains independently configured at ten minutes.
- `CF_MAX_EVENT_ATTEMPTS` defaults to `3`
- `CF_RETRY_DELAY_MS` defaults to `30000`
- `CF_WEB_CONTROL_TIMEOUT_MS` defaults to `30000`
- `CF_RUNNER_COMMIT_TIMEOUT_MS` defaults to `45000` and must exceed
  `CF_WEB_CONTROL_TIMEOUT_MS` by at least 5 seconds
- `CF_RUNNER_READY_TIMEOUT_MS` defaults to `20000`. A shorter caller deadline
  does not cancel a recent platform cold start; later readiness checks rejoin
  that same start until this container-owned window expires.
- `CF_ALLOWED_RUNNER_SECRET_KEYS` to seed `HOSTED_EXECUTION_ALLOWED_RUNNER_SECRET_KEYS` in the rendered worker config
- `HOSTED_EXECUTION_CONTAINER_ROLLOUT` selects native `gradual` (default), explicit `immediate`, or `worker-only`. Follow the Production rollout policy above for compatibility evidence and first-writer transitions.
- `HOSTED_EXECUTION_RUNNER_ENV_PROFILES` adds deploy-time profiles on top of the runtime's minimal `assistant` baseline; deploy automation defaults to `hosted-email,linq,mapbox,telegram`. Hosted device-sync runtime config is resolved from worker env directly rather than a runtime-env profile.
- `HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS` defaults to `600000` and bounds
  conversation warmth from the latest accepted inbound user's original server
  receipt. `HOSTED_EXECUTION_RUNNER_LIFECYCLE_REEVALUATION_MS` defaults to
  `60000` independently. RunnerContainer uses the existing SDK schedule owner
  (not a replacement `alarm`) to check that absolute deadline despite generic
  request activity. An invocation's completion, cleanup, replay, responses,
  device work, and published wakes never grant a new ten-minute grace period.
  Active work and uncertain health/stop state remain protected by the existing
  lifecycle lock, exact interaction generation, child active-work count, and
  safe-stop/recovery paths. The SDK task is pre-armed before asynchronous checks
  because the SDK consumes a callback even on failure. Dirty runtime work still
  checkpoints under its own owner; no host-owned checkpoint intent is added.

  Receipt-deadline rollout is consumer-first: deploy the Worker consumer before
  promoting the new runner image, using the existing deployment/release gates.
  An old image's missing `conversationActivityReceivedAtEpochMs` grants no idle
  warmth, but its validated active count still protects all in-flight work.
  This can cause an earlier safe cold start during the transition. The new
  image temporarily emits `conversationWarmActivityCompletedAtEpochMs` as a
  wire alias of the same receipt watermark for the preceding Worker; it never
  stores or mints a completion timestamp. A rollback to the old Worker can
  temporarily restore its old generic-activity scheduling policy, but not
  interrupt active work. Keep this one alias only through the supported Worker
  rollback window and old-Worker drain; remove it once that rollback floor is
  advanced. No Temporal/Web rollout or checkpoint-signal change is required.
  Process replacement clears warmth rather than restoring a completed lease;
  DO replacement recovers the SDK task and checks the live process.

- `HOSTED_EXECUTION_STANDBY_MODE` defaults to `off`; `shadow` maintains ready
  inventory without allocating it, and `allocate` lets authenticated foreground
  conversation work claim it. Modes control inventory only; all fresh cold
  targets use the unified fleet as well. Background-only work may reuse its
  member-owned warm target but never consumes ready inventory. Pending targets
  reconcile before new allocation. Invalid modes fail deploy/runtime parsing.
- `HOSTED_EXECUTION_STANDBY_TARGET` defaults to `2`, accepts integers from `0`
  through `32`, and cannot exceed the unified application's capacity. This is
  a total global ready inventory, not a per-region reservation. During the
  overnight quiet window (`01:00`–`06:00 America/New_York`), the coordinator's
  effective target drops to `0` so idle standby slots drain and retire cleanly,
  then resumes on the `06:00 America/New_York` scheduled tick. Rendered Worker
  config carries its canonical string value.
- `CF_CONTAINER_MAX_INSTANCES` is the total member fleet budget (default `1000`
  for an unconfigured environment, with zero legacy reservation).
  `CF_LEGACY_STANDBY_CONTAINER_MAX_INSTANCES` reserves part of that total for
  the legacy standby application during drain. The unified application's limit
  is total minus legacy; the fixed deploy-smoke instance remains outside this
  member budget. When supplying a total, explicitly supply the legacy
  reservation, including `0` after drain. The old
  `CF_STANDBY_CONTAINER_MAX_INSTANCES` setting is rejected rather than silently
  reinterpreted. See the migration procedure below.

The `conversationWorkPending` request extension is a separate receiver-first
rollout: deploy this accepting Cloudflare version before a Temporal worker emits
the optional field. The older exact-key parser rejects it. Old Temporal workers
continue to work with omission, and no Web, database, pool-size, or environment
change is needed. Before enabling the producer, prove the live Worker release
contains the accepting parser. After deployment, exercise a signed Temporal
default request derived from conversation lag and observe a claimed standby,
then verify background-only work remains excluded and ordinary runtime
completion clears its exact fence. Producer rollback is compatible with the
new receiver; roll back and drain the producer before any receiver rollback
below this request contract.
- `HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT` defaults to `production` for
  direct/local artifact rendering. The manual deploy workflow derives it from
  the selected `preview` or `production` target; do not configure a conflicting
  GitHub Environment value.
- `HOSTED_R2_PRESIGN_ENDPOINT` optionally overrides the default account-scoped
  R2 S3 endpoint for direct snapshot presign URLs. Normally leave it unset. If
  set for deploys, it must be `https://<account-id>.r2.cloudflarestorage.com`.
  Hosted-local dev, worker-only, and E2E profiles inject local MinIO flags;
  those local flags must not be set for deploys.

`CF_MAX_EVENT_ATTEMPTS` renders to `HOSTED_EXECUTION_MAX_EVENT_ATTEMPTS` and is
the per-user Durable Object consecutive failure cap. Exhausted runners stop
scheduling retry alarms until fresh nudge/manual input resets the counter.

#### Unified fleet migration and rollback

Merge the matching public renderer/runtime and private deploy-forwarding changes
before deploying. The private workflow requires the unified fleet environment
contract from the selected public revision and checks the rendered total,
legacy reservation, global placement, ready target, and mode before deployment.
It deliberately rejects an older renderer instead of guessing capacity semantics.

For a deployment migrating a regular limit of `648` and standby limit of `100`,
configure `CF_CONTAINER_MAX_INSTANCES=748` and
`CF_LEGACY_STANDBY_CONTAINER_MAX_INSTANCES=100`, then remove the retired
`CF_STANDBY_CONTAINER_MAX_INSTANCES` setting. This initially keeps the application
limits at 648 unified plus 100 legacy, with one separate deploy-smoke instance.
It does not reserve 100 ready containers. The new ready target is independently
configured with `HOSTED_EXECUTION_STANDBY_TARGET=2`.

Deploy the Worker and matching image with standby mode `off` first. Retain the
existing Durable Object exports, bindings, and migration history, including `v7`.
New warm and cold targets use `RUNNER_CONTAINER` and globally eligible placement;
existing exact-user and ENAM standby references continue through their original
namespace and exact retirement path. There is no new member coordinator or
cross-namespace identity rewrite. Old coordinators drain their own pristine slots.
A mixed rollout must prove both a retained legacy binding and a new opaque binding
can complete or retire through their exact owner before allocation is enabled.

Use `shadow` to verify two current-release pristine slots can stay ready, failed
preparations recover, and stale slots drain. Then enable `allocate` and verify
concurrent authenticated foreground requests claim distinct slots, background-only
starts do not claim inventory, and completion clears the member's exact fence.
Mode changes do not require a Web or Temporal change; preserve the already deployed
`conversationWorkPending` receiver/producer contract described above.

Keep the legacy reservation until its running containers have drained. Reduce it
explicitly as capacity is released; at `0`, the unified application receives the
entire member budget. Keep the zero-capacity legacy application and Durable Object
binding while dormant stored references can still require recovery. Removing the
binding or class requires separate proof that both live and dormant references
are gone; a low running-container count alone is insufficient.

Turning mode `off` stops speculative warm inventory; it does not undo the unified
cold lifecycle or terminate bound member work. Once a new opaque target has been
persisted, versions that cannot read that identity are below the rollback floor.
Forward-deploy compatible fixes while retaining both namespace readers. Any actual
Cloudflare rollback still requires explicit authorization for that exact action.

Ready inventory shares finite fleet capacity with member-owned containers, so a
burst beyond available warmth or full fleet saturation can still cold-start or
wait for capacity. Observe warm-hit rate, refill duration, claim/bind timeouts,
retirement failures, and foreground latency after an authorized rollout. Validate
current account quotas and pricing before changing the total budget; source
limits do not prove live account headroom.

Observability:

- `CF_LOG_HEAD_SAMPLING_RATE` defaults to `1`
- Keep automatic Worker traces disabled. Cloudflare records full fetch URLs and
  email envelope addresses in automatic spans. This Worker handles provider
  credentials and private media capabilities in URLs. Use its redacted
  application logs for diagnostics. [Cloudflare span attributes](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/)

Signed hosted-web callback metadata:

- `HOSTED_WEB_CALLBACK_SIGNING_KEY_ID`

Hosted crypto authority metadata:

- `HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION`
- `HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM`
- `HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON` for additional `verify_only` or
  `disabled` public verification keys
- `HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID`
- `HOSTED_CRYPTO_ENV`

### Hosted crypto standby-key preload

Treat a hosted authority or Cloudflare automation key change as a reader-first
compatibility rollout. The protected GitHub Environment is the Cloudflare
deploy source of truth: store
`HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON` as an environment variable and
`HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON` as an environment
secret. Vercel Production must receive the same authority verify keyring plus
`HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON`. Updating Vercel
configuration is incomplete until the Web app is redeployed; updating the
GitHub Environment is incomplete until the protected Cloudflare workflow
renders, syncs, deploys, and proves the live Worker bindings.

For a non-active preload, create a new non-exportable version on the existing
GCP KMS asymmetric signing key and add its public key as `verify_only` on both
Web and Worker. Generate the ML-KEM-768 Cloudflare recipient keypair with an
operating-system cryptographic random source, retain the private JWK only in an
approved local secret store during transfer, add its public entry to Web as
`disabled`, and add its private entry to Cloudflare as `decrypt_only`. Keep all
required single-key variables unchanged, deploy Web first, then deploy
Cloudflare, and confirm production envelope key-reference aggregates are
unchanged. Provider inspection and logs must show names, scopes, statuses, and
counts only—not keyring JSON, PEM bodies, JWKs, or production rows.

Before merging or deploying PR 9, activate ML-KEM-768 for Cloudflare automation and all configured attested TEE and recovery recipients on the dual-accept release. Then run fresh active-root rotation for ingress and runtime. Check every recipient wrap across control, device, ingress and runtime for both `active` and `decrypt_only` roots. Rewrap remaining classical roots or migrate their data and retire them. Repeat the check until zero classical recipient wraps remain on readable roots.

Verify the callback rotation, authority re-signing, device-webhook Queue and DLQ drain, and PR #5604 Web deployment. Deploy the Settings export flag on Web and drain older Web instances before deploying the strict Worker. To roll back, restore a PQ-configured dual-accept Worker before reverting Web below the export-flag release. The strict Worker returns HTTP 400 for legitimate Settings v1 browser exports without that flag. See the [hosted crypto cutover](../../agent-docs/SECURITY.md#hosted-crypto-cutover).

Web build and Worker deploy preflight must use the same runtime-state standby
acceptance contract before either provider can promote code. It rejects
malformed or active optional entries, rejects private material in Web's public
ring or a private keyring in Web runtime, and permits Cloudflare entries only
for `cloudflare-automation-secret`. Both provider gates also reject an optional
entry that collides with the required active authority or Cloudflare key ID,
because runtime overlay would otherwise replace it. Before either provider
gate accepts a ring, identifiers must also remain unique after the same trimming
used by runtime constructors. Web public entries and their JWKs use closed raw
schemas, and a duplicate-aware scan runs before the first `JSON.parse` for all
three rings. Duplicate raw members, sibling private material, and undeclared
fields fail before Vercel.
Before any provider mutation, load all three proposed payloads from approved
secret stores into the process environment together with the current active
IDs and the operator-only
`HOSTED_CRYPTO_STANDBY_AUTHORITY_KEY_VERSION` and
`HOSTED_CRYPTO_STANDBY_CLOUDFLARE_AUTOMATION_KEY_ID`. Run the Web
`hosted-crypto:env-check` script with `--require-complete-preload`; complete
mode requires the intended `verify_only` / `disabled` / `decrypt_only` entries
to survive under distinct proposed IDs, imports the exact proposed authority
PEM as its declared authority algorithm, and wraps then unwraps an ephemeral
challenge through each matched Cloudflare recipient keypair. The two
proposed ID inputs are non-secret one-shot validation metadata; do not add them
to a provider runtime.
Validation errors identify only the configuration field. Do not put values in
arguments or bypass either gate.

Record the current ready Vercel production deployment before preload. Deploy
Web first, then prove the unchanged active Web crypto-context path against
current envelopes before changing the Worker. A successful build alone is not
proof; restore the recorded Web deployment if that live check fails. After the
protected Cloudflare deploy, require Worker preflight, managed-container smoke,
and unchanged privacy-safe envelope-reference aggregates. The current active
Vercel deployment and unchanged active single-key bindings remain the rollback
floor throughout standby preload.

The Cloudflare private keyring's canonical deploy hop renders the ignored
`apps/cloudflare/.deploy/worker-secrets.json` payload under a mode-`0700`
directory with mode `0600`, then supplies that file only as Wrangler's
`--secrets-file`. The protected production workflow runs on an ephemeral
worker, so worker disposal removes the payload. A direct or local deploy must
remove that exact generated file after both success and failure. It is an
ephemeral transport, not a source of truth; the approved local secret store and
protected GitHub Environment secret remain the owners. Never place private JWK
values in CLI argument values, logs, tracked or review artifacts, or any other
plaintext file.

Standby preload is not authority activation or envelope rotation. Do not change
an active key id/version, re-sign or rewrap domain-root envelopes, disable a
current key, or remove compatibility entries until a separately reviewed
production mutation owner exists. That later operation must deploy all readers
first, preserve the current Cloudflare private key for the entire compatibility
window, migrate in bounded batches, prove healthy reads, and prove zero active
or `decrypt_only` envelope references before retirement.

Hosted assistant config:

- `HOSTED_ASSISTANT_PROVIDER`; only `openai` is supported.
- `HOSTED_ASSISTANT_MODEL`; worker deploy preflight requires an explicit allowance-priced direct OpenAI model slug. Supported slugs include `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6-luna`, `gpt-6.2-astra`. GPT-6.1 Terra is the managed OpenAI personal-chat default; Web selects GPT-6.2 Sol for all groups. Production deploys require `HOSTED_ASSISTANT_REASONING_EFFORT=low`.
- `HOSTED_ASSISTANT_APPROVAL_POLICY`
- `HOSTED_ASSISTANT_REASONING_EFFORT`
- `HOSTED_ASSISTANT_SANDBOX`

When changing hosted assistant model pricing or allowance enforcement, deploy the
Cloudflare Worker/runner model contract before or atomically with the hosted web
allowance logic so runtime usage callbacks keep using an allowance-priced model.
Vault-share selector-scope production deploys must also use
`container_rollout=immediate` until the distance/count selector-scope runner
bundle has fully rolled out and the rollback window to a bundle without exact
scope support has closed. The destination mailbox importer does not negotiate
projection-scope capability, so a gradual rollout could leave a warm old runner
importing a selector-scoped delivery wake it cannot preserve.

Opt-in runtime integrations:

- `HOSTED_EMAIL_DEFAULT_SUBJECT`
- `HOSTED_EMAIL_DOMAIN`
- `HOSTED_EMAIL_FROM_ADDRESS`
- `HOSTED_EMAIL_LOCAL_PART`
- `HOSTED_PHYSICAL_NOTES_ENABLED`
- `MURPH_ANDROID_APP_ENABLED`
- `LINQ_API_BASE_URL`
- `TELEGRAM_API_BASE_URL`
- `TELEGRAM_BOT_USERNAME`
- `TELEGRAM_FILE_BASE_URL`
- `DEVICE_SYNC_PUBLIC_BASE_URL`
- `JUNCTION_ENV`
- `JUNCTION_REGION`
- `JUNCTION_PROVIDER_FILTER`
- `JUNCTION_PUSH_SOURCE_RECOVERY_ENABLED`
- `JUNCTION_SUMMARY_RESOURCES`
- `JUNCTION_SUMMARY_BACKFILL_DAYS`
- `JUNCTION_TIMESERIES_BACKFILL_DAYS`
- `JUNCTION_RECONCILE_DAYS`
- `JUNCTION_RECONCILE_INTERVAL_MS`
- `JUNCTION_REQUEST_TIMEOUT_MS`

`HOSTED_PHYSICAL_NOTES_ENABLED` exposes the hosted physical-note tool only when
set to exactly `true`; leave it unset to keep the tool disabled. Set it as a
GitHub `production` environment variable, and only after Web's Lob
configuration is live (see `agent-docs/product-specs/physical-notes.md`,
Deployment).

`DEVICE_SYNC_PUBLIC_BASE_URL` is optional. When set, it may select a stable
provider callback/webhook path on the hosted Web hostname, but it must not use a
separate device-sync hostname. Both production and preview preflight reject the
explicit split-host shape before render, secret sync, lifecycle mutation, or
deploy. When it is unset, hosted Web build validation—not Cloudflare
preflight—proves the derived callback hostname against every configured browser
surface.
Correct the callback hostname before either Web or Worker deployment, and ship
the Web start/build guard with the Cloudflare preflight change. During a skewed
rollout the Web start guard still fails closed before OAuth state or provider
authorization; do not bypass it to recover an invalid split-host environment.

`JUNCTION_PUSH_SOURCE_RECOVERY_ENABLED` is an explicit production rollout gate
for the bounded Garmin push-source recovery ladder. Leave it unset until a
scoped operator recovery proves Junction enabled Bulk Trigger Historical Pull
for the team; the vendor disables that Link Migration endpoint by default.
After that proof, set the GitHub `production` environment variable to exactly
`true`, deploy Cloudflare, and confirm aggregate recovery attempt/status
metadata appears before relying on the ladder. A gated endpoint must remain an
`unavailable` operational result, not a reason to reset or deregister a shared
Junction connection. Disabling the variable and redeploying stops new automatic
attempts without changing existing connection state.

Device-webhook burst transport requires a main Queue and DLQ named from the
deployed Worker (`<worker>-device-webhooks` and
`<worker>-device-webhooks-dlq`). Create both before deploying the Worker config.
Keep Web's comma-separated `HOSTED_DEVICE_WEBHOOK_QUEUE_PROVIDERS` rollout gate
empty while deploying the callback and consumer. Deploy Web first: an old
Worker sends callbacks of at most 25 entries, which the new Web reader accepts.
Then deploy the Queue-capable Worker, which may send up to 100 entries; deploying
that Worker against old Web would make callbacks above 25 fail closed and retry.
Start with one provider and prove Queue depth returns to zero, no DLQ rows
appear, no more than four independent account lanes run, and each account stays
serial before expanding. To roll back, clear the Web gate first, drain the main
Queue through the still-deployed consumer, retain the encrypted DLQ for bounded
recovery, and remove the consumer/bindings last.
During Cloudflare automation-key rotation, keep the prior private key as
`decrypt_only` until Web uses the new public key and both the main Queue and
encrypted DLQ are proven free of envelopes wrapped to the prior key. Queue/DLQ
retention is part of the key-retirement floor; elapsed rollout time alone is not
proof that the old key is safe to disable.
Prepared webhook parsers have the same retention floor: keep every decoder for
an emitted `murph.device-sync-prepared-webhook.*` schema readable until both
Queues and all supported redrive paths are proven free of that version. A
provider signing-secret or parser rotation needs no overlap for already queued
events because Web froze verified prepared meaning before provider acknowledgement.

The Queue-health Durable Object reads only native main-Queue and DLQ metrics.
It pages both configured operator chats immediately when the DLQ is nonempty,
when the oldest main-Queue message reaches 15 minutes, or after two consecutive
metric failures. A failed first page retains its exact body and Linq
idempotency key for the next five-minute check, while hourly pacing applies
only to successful repeat pages in the same continuously open incident. Keep
`HOSTED_DATABASE_ALERT_ENABLED=1` and the existing Linq alert secrets configured
for production so both independent monitors run.

For encrypted DLQ recovery, first fix the admission failure and retain every
Cloudflare automation private key still referenced by either Queue. Pause the
main Queue consumer while producers continue writing. Temporarily configure the
same Worker as the DLQ consumer with batch size 100, five-second batching,
concurrency one, ten retries, a 30-second retry delay, and the paused main Queue
as that temporary consumer's dead-letter target. Wait until DLQ metrics report
zero, remove the temporary DLQ consumer, resume the ordinary main consumer, and
verify that main depth returns to zero while the DLQ stays empty. Do not purge,
download, decrypt, or manually copy messages. This redrive acknowledges only
successful canonical admissions; work that still fails returns encrypted to the
paused main Queue instead of being deleted. Keep both Queues at the configured
14-day retention throughout recovery.

Native parser binaries are owned by the runner image and passed to the hosted runtime through explicit parser toolchain config, not deploy-time env overrides. Hosted audio transcription has no in-image model: the parser toolchain points at the Worker-mediated `murph-transcribe.worker` host and the Worker calls the Workers AI `AI` binding (`@cf/openai/whisper-large-v3-turbo`).

If the selected GitHub environment already defines container sizing overrides, update these existing vars there as well:

- `CF_CONTAINER_INSTANCE_TYPE={"vcpu":2,"memory_mib":6144,"disk_mb":6000}`
- `CF_CONTAINER_MAX_INSTANCES=1000`
- `CF_LEGACY_STANDBY_CONTAINER_MAX_INSTANCES=0` after legacy drain; during
  migration set the explicit reservation within the total budget above.
- `HOSTED_EXECUTION_STANDBY_TARGET=2` for two globally eligible ready slots.

When hosted email sender identity is configured, deploy automation renders one native `send_email` binding named `HOSTED_EMAIL` and constrains it with `allowed_sender_addresses` to that resolved sender address. Hosted email outbound send no longer requires a runtime Cloudflare account id or email-send API token inside the Worker.

## Optional Secrets

Hosted assistant provider and channel secrets:

- `MAPBOX_ACCESS_TOKEN`, and `TELEGRAM_BOT_TOKEN` when those
  hosted runtime integrations are enabled. `LINQ_API_TOKEN` is no longer
  optional because the independent database-health page owner uses it. These
  are Worker-owned credentials, not raw child-container env.

Hosted usage-reporting secrets:

- `HOSTED_AI_USAGE_REPORTING_SECRET` when stable anonymized usage attribution should be added by the Worker/web-control proxy before records reach hosted web. This secret must stay Worker-owned and must not be forwarded into the hosted runtime env.
- Cloudflare runner start authority accepts neither signed usage-allowance
  decisions nor a live Web usage-gate callback. Web preserves conversation
  mailbox input before admission, Temporal/runtime admission gates model-capable
  work, and runtime/provider spend enforcement still happens before model calls.
- Cloudflare/runner #587 or newer is the permanent rollback floor before
  deploying or rolling back a Web build that omits the retired callback route.
  A Web rollback that restores the unused route is safe; rolling Cloudflare
  below that floor while the route is absent is not.

Hosted web data API secrets:

- `MURPH_DATA_API_KEY` when hosted runner product-label lookup should call
  `${HOSTED_WEB_BASE_URL}/api/foods` or
  `${HOSTED_WEB_BASE_URL}/api/supplements`. This secret is injected by the
  Worker intercept and must not be forwarded into the hosted runtime env. Hosted
  web must have `MURPH_LABELS_DB_URL` configured for both food and supplement
  lookup; `MURPH_SUPPLEMENT_DB_URL` is not a runtime fallback.

Opt-in execution integrations:

- `HOSTED_EMAIL_SIGNING_SECRET`
- `DEVICE_SYNC_SECRET`
- `JUNCTION_API_KEY`
- `JUNCTION_CLIENT_USER_ID_SECRET`
- `JUNCTION_WEBHOOK_SECRET`
- `LINQ_WEBHOOK_SECRET`
- `MAPBOX_ACCESS_TOKEN`
- `TELEGRAM_BOT_TOKEN`
The documented deploy surface is intentionally limited to the vars and secrets above for the narrowed execution plane and its opt-in runtime integrations.

### Inbound message-content retention rollout

This rollout has an irreversible transcript cutover and must use two phases:

1. Deploy the Cloudflare Worker and stamping-capable runner bundle with
   `container_rollout=immediate`. Drain old warm bundles, prove the deployed
   fingerprint, and verify that newly written user transcript entries carry
   `contentReceivedAt`. This Worker/runner version is also the rollout floor:
   its ambiguous-completion recovery requires both a workspace-version advance
   and a changed checkpoint timestamp before it releases a runtime fence.
2. Before the Web migration, count persisted workspace snapshots and compare
   the aggregate with the existing retention-cron capacity of five snapshots
   per successful hourly run plus an explicit full-run signal-failure
   allowance. Stop if that queue cannot drain safely in the rollout window; do
   not add a second dispatcher as part of this release.
3. Record the verified runner-convergence instant, then deploy Web with the
   additive mailbox retention columns. The phase-one migration re-arms every
   persisted workspace snapshot once, advances the workspace CAS version, and
   leaves checkpoint time unchanged. A runtime that read the pre-rearm version
   must conflict and retry instead of clearing the wake; the Worker must not
   treat that migration-only version advance as runtime progress. Monitor the
   existing cron until no due snapshot remains; each restored runtime scrubs
   receipt-backed captures, parser output, projections, inputs, and stamped
   transcripts while preserving every unstamped legacy transcript entry.
   Phase one is incomplete until the queue reaches zero.
   If the Web migration was applied before runner convergence, first prove the
   stamping-capable runner fingerprint across the fleet, then ship the additive
   `20260728050000_rearm_hosted_mailbox_content_retention` recovery migration.
   It repeats only the wake, attempt-marker reset, and CAS advance; it does not
   alter content or checkpoint time. Start the drain window from that recovery
   migration and keep monitoring the same due queue to zero.
4. Keep legacy unstamped transcript entries intact for 30 complete days after
   the convergence instant and until phase one has drained, whichever is later.
   Newly stamped entries and the other receipt-owned message carriers use their
   exact inclusive 30-day deadlines after their initial snapshot drain.
5. Only after both gates, ship a separate phase-two migration that
   re-arms persisted snapshots again and enables retirement of every remaining
   unstamped user transcript entry. Verify retention wake convergence,
   checkpoint publication, policy-non-reply counts, and content-retirement
   counts before declaring the cutover complete.

Do not infer legacy receipt time from transcript creation, accepted-turn
journals, or input events, and do not enable the phase-two legacy scrub early.
Normal snapshot cleanup can discard those joins, so an early scrub can
irreversibly erase recent user context while leaving the paired assistant
reply. The phase-one rearm and drain gate are required: omitting either one
strands other receipt-backed message carriers in dormant snapshots beyond
their deadline.

### Generated-image capture retention rollout

Generated-image retirement reuses the existing retention wake and bounded
hourly dispatcher. Roll it out in this order:

1. Deploy the generated-image-retention-capable Worker and runner bundle with
   `container_rollout=immediate`. Prove the deployed runner fingerprint and
   drain old warm bundles before changing workspace wake state. Prove that new
   captures checkpoint the earliest exact retention cutoff and that an
   interrupted tombstone receipt replays from the prior snapshot.
2. Count persisted snapshots and compare that total with the existing
   retention-cron capacity of five snapshots per successful hourly run plus an
   explicit signal-failure allowance. Stop if the queue cannot drain safely in
   the rollout window; do not add a second dispatcher.
3. Deploy Web with
   `20260805010000_rearm_generated_image_capture_retention`. The migration
   re-arms every persisted snapshot on `inbox_media_retention`, clears the prior
   signal-attempt marker, advances the workspace CAS version, and leaves
   checkpoint time unchanged. A runtime that read the previous version must
   conflict and retry instead of clearing the new wake.
4. Monitor the existing cron until the due snapshot queue reaches zero. Verify
   generated-image tombstone checkpoints, deleted lookup replay, blocked-image
   retry counts, and the absence of retention failures before declaring the
   rollout complete.

### Retired WhatsApp configuration

Removing WhatsApp bindings from the deploy workflow does not delete values that
are already stored by Cloudflare or Vercel. Roll this removal out in this order:

1. Deploy Web first so `/api/whatsapp/webhook` can no longer append new mailbox
   rows.
2. Before deploying the Worker or runner, prove there are zero unconsumed,
   nonterminal hosted-mailbox rows whose dedupe key starts
   `whatsapp:message:`. Let the old runner drain them; if zero-row proof cannot
   be obtained, stop the rollout rather than making the new runtime decode old
   payloads.
3. Deploy the Worker and runner with `container_rollout=immediate`, prove runner
   bundle convergence, and confirm there are no mailbox-payload decode failures.
4. Revoke the upstream WhatsApp access token and disable the Meta webhook and
   phone-number integration so the provider can no longer deliver messages or
   accept API calls for Murph.
5. Delete the retired `WHATSAPP_*` vars and secrets from every deployed
   environment through the provider CLI or dashboard without downloading their
   values.

This operational cleanup must not delete or rewrite historical hosted-consent
events: the removed consent scope is inert, and current launch consent remains
valid without asking members to consent again.

## Local Validation And Artifact Render

From the repo root:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --dir apps/cloudflare typecheck
```

Render deploy artifacts with the minimum execution-plane env:

```bash
export CF_WORKER_NAME=hosted-runner-staging
export CF_BUNDLES_BUCKET=hosted-execution-bundles-staging
export CF_BUNDLES_PREVIEW_BUCKET=hosted-execution-bundles-staging-preview
export CF_PUBLIC_BASE_URL=https://hosted-runner-staging.example.workers.dev
export HOSTED_EXECUTION_DEPLOY_CONTEXT=preview
export HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT=preview
export HOSTED_WEB_BASE_URL=https://web-staging.example.test
export HOSTED_WEB_PRODUCTION_BASE_URL=https://web.example.test
export HOSTED_EXECUTION_VERCEL_OIDC_TEAM_SLUG=your-team
export HOSTED_EXECUTION_VERCEL_OIDC_PROJECT_NAME=your-project
export HOSTED_R2_PRESIGN_ACCOUNT_ID=your-cloudflare-account-id
export HOSTED_R2_PRESIGN_BUCKET_NAME=hosted-execution-bundles-staging
export HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID=cloudflare-automation:v1
export HOSTED_CRYPTO_ENV=preview
export HOSTED_ASSISTANT_PROVIDER=openai
export HOSTED_ASSISTANT_MODEL=gpt-6.1-terra
export HOSTED_ASSISTANT_REASONING_EFFORT=low

# Set required secret-valued variables outside this snippet before running:
# HOSTED_R2_PRESIGN_ACCESS_KEY_ID, HOSTED_R2_PRESIGN_SECRET_ACCESS_KEY,
# HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION,
# HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM,
# HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK,
# HOSTED_LOG_FINGERPRINT_SECRET,
# HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK, MURPH_DATA_API_KEY, OPENAI_API_KEY.
pnpm --dir apps/cloudflare deploy:preflight
pnpm --dir apps/cloudflare deploy:artifacts
```

To inspect the runner bundle and generated Wrangler config independently:

```bash
pnpm --dir apps/cloudflare runner:bundle
pnpm --dir apps/cloudflare deploy:config:render
```

Local deploys and Docker smoke checks also prepare the stable native base image:

```bash
pnpm --dir apps/cloudflare runner:docker:base
```

That image is prepared in the local Docker cache under the stable GHCR tag
`ghcr.io/cobuildwithus/murph-cloudflare-runner-base:node24.22.1-codex0.173.0-runtime1`,
which is also the final app-layer Dockerfile default. Using the pullable GHCR
name avoids BuildKit treating the prepared base as a Docker Hub `library/*`
image during local Wrangler container builds.
The base Dockerfile builds the CLI from checksum-pinned Codex 0.173.0 source
with `patches/codex-websocket-ack.patch` and
`patches/codex-prompt-cache-retention.patch`, preserving the matching release's Code Mode
host and sandbox resources. The WebSocket patch adds a 15-second first-frame
WebSocket timeout; subsequent frames retain the native stream idle timeout. Browser live voice and its native adapter
are retired. The Web page, public and internal call admission, invocation media
retention and Worker Live forwarding are removed; historical mailbox/usage
readers remain. Roll out Web retirement before the new runner so old browser
clients cannot start calls against the retired native interface.

The Dockerfile and both patches enter the source fingerprint. The native package records
the upstream revision and combined patch digest in `murph-source-revision`. Regenerate the
patches against the exact source tag, run affected upstream
Rust tests and `pnpm --dir apps/cloudflare verify:codex-upstream-source`, and keep
the npm helper checksum aligned. The permission-sandbox lane verifies the image's
websocket fallback, provider conformance and sandbox boundaries. Cold builds need
the existing trusted BuildKit cache; application-only changes reuse compilation.

Codex CLI 0.173.0 bundles the product models. The runner uses the pinned
GPT-6.2 launch entries to preserve hosted attachment support. Missing product
models fail the image build.
Codex 0.158 broadens `httpConnectionFailed` to include unexpected HTTP statuses.
Murph keeps permanent HTTP rejections terminal while preserving recovery for
transport failures, timeouts, throttling, and server failures. The new
`flexUnavailable`, `serverOverloaded`, and `policyCapacityUnavailable`
classifications use Murph's existing five-minute capacity retry; none triggers
connection recovery. Recap show writing is the owner-authorized exception to
remaining on Flex indefinitely: its retained first-attempt time permits standard
service on the next attempt at or after twenty minutes. A standard-tier capacity
failure settles through existing failed-recap recovery instead of extending the
retry budget. The existing system mailbox owns re-wakes, and existing session
snapshots retain the recap's native binding. Media authority remains in the
per-turn host-memory map, so a new attempt regenerates earlier media rather than
trusting files or metadata retained in the writable vault. There is no durable
media provenance receipt, in-process capacity wait or new invocation deadline.
Other turns keep their existing tier policy. No Web schema or wire change is required. `modelNotFound`
remains terminal even when provider prose contains a retry or rate-limit hint.
Codex 0.169.0 defaults fresh native memory profiles to v2, but the shared hosted
config still disables the memory feature, generation, and use. Its newly stable
reasoning-effort override remains enabled by the upstream default, as intended
by the 0.165.0 release; Murph still sends its selected effort on each turn.
`instant_interrupt` and `code_mode_interrupt` stay explicit process overrides.
This upgrade changes the runner base fingerprint, but no Web/Worker payload or
workspace snapshot schema. Build the new base and final runner together through
the existing deploy path; version-fenced containers replace the old runtime.
Keep the prior complete runner artifact as the rollback candidate; reverting
only the base tag would separate the binary from its reviewed route inventory.
Before deployment, require exact-head Linux egress/catalog and hosted continuity
proof. After deployment, verify `codexVersion` in runner smoke and bounded
provider-start/resume error aggregates. Production deployment and any rollback
remain separately authorized operations.
It contains Node, Python 3 exposed as both `python3` and `python`, pinned `@openai/codex` with its bundled Linux sandbox resources, `jq`, `ripgrep`, `ffmpeg`, and PDF tooling from Poppler plus `file` and `qpdf`, but no app bundle, worker secrets, or local speech models.
Roll the runner and Web model readers out together before releasing new
preferences to older consumers. Replace warm native processes through the
normal image rollout. Stored Astra and Sol preferences resolve to the current
model in their family. Historical usage retains its original model and rates.

The final app-layer image merges the bundled Terra and Luna catalog with the pinned
GPT-6.2 Sol and Astra launch entries, restricts Astra to the authorized catalog, builds a separate two-model catalog for scheduled Flex execution, forces mixed `tool_mode: code_mode`, validates the exact catalog with `jq`, and exposes it through `MURPH_HOSTED_CODEX_MODEL_CATALOG_JSON`. Hosted app-server turns can therefore keep the code executor, expose native `tool_search` for deferred dynamic tools, and send OpenAI `service_tier: flex`; individual tool `deferLoading` flags still keep broad schemas out of the initial model-visible surface. The deploy smoke validates the GPT-6.2 Sol default configuration and uses GPT-6 Luna for its bounded live turn, and native Codex validation rejects a non-product per-spawn model before provider traffic. Hosted Codex MultiAgent V2 is enabled through the generated `[features.multi_agent_v2]` config table, which also carries Murph's proactive-delegation tool and mode hints: delegate bounded background work that would otherwise block the immediate reply. Hosted launches must not pass a boolean `features.multi_agent_v2` override because that would replace the table and drop those hints. Per-spawn model selection stays disabled unless Web's existing assistant-configuration owner confirms that the current managed runtime is authorized for the full product-model catalog; Cloudflare forwards that one decision, and missing projection disables only the optional selector. Deploy the Cloudflare/runtime consumer before the Web producer so mixed versions fail closed without blocking ordinary replies or inherited-model children. The Codex App Server stays warm for the container lifetime; catalog changes take effect through normal container or process replacement, not per-turn restart.
The runner bundle is root-owned and mode-normalized in an intermediate image
stage, then copied once into a fresh final base stage. Keep that normalized-copy
boundary instead of applying a recursive permission change after the final
bundle copy: a post-copy `chmod` creates another application-content layer while
the runtime still needs only one immutable `/app` tree.
`runner:docker:base` first reuses a GHCR-published base image when its source-fingerprint label matches the checked-out `Dockerfile.cloudflare-hosted-runner-base` and native patch; otherwise it rebuilds locally. Pass `-- --force` to rebuild from the checked-out Dockerfile without adopting a GHCR base image; deploy-capable production paths use that forced path so GHCR stays a CI/local cache instead of production image authority. Pull-request hosted-local E2E does not authenticate to GHCR before running PR-controlled code, so the GHCR runner base package must be public for fast anonymous PR cache pulls. The protected-main `.github/workflows/cloudflare-runner-base-image.yml` workflow publishes the base image with `GITHUB_TOKEN`.
`runner:docker:base -- --wait-published` waits up to 90 minutes for the exact
Dockerfile/patch fingerprint's published Linux/AMD64 image config. It inspects
bounded registry metadata, checks the source label, and never pulls layers or
compiles a missing image. Application-only commits may reuse an earlier matching
publication; an unrelated successful publisher run is not readiness evidence.
`runner:docker:base -- --accept-published-version` prefers the exact image and
otherwise adopts the newest published image for the same version tag, even when
its source label is older, before it would compile. Only the one-vCPU latency
comparison uses it, and only when base and candidate share the base image
source, because both sides then run on the same image. It cannot be combined
with `--force`, `--push`, or `--wait-published`, so no deploy, publication, or
native behavior proof can adopt a stale image.
Registry errors, stale labels, wrong platforms, and deadline exhaustion fail
closed without weakening normal image admission or native sandbox proof.

An explicitly authorized operator can prebuild and publish through the same
`--push` command before CI starts; see
[Prebuild the native image locally](README.md#prebuild-the-native-image-locally)
for GHCR authentication, builder setup, shared-tag coordination, and matching
compiler settings. This publishes build artifacts and cache only. Production
credentials and deployment remain in the protected private workflow.

The public Web admission workflow runs this wait in a separate prerequisite job
before entering the credentialed admission job or minting its one-hour private
App token. The existing 80-minute admission job, 58-minute controller credential
budget, and E2E timeouts remain unchanged. The private integration companion gates
`worker_release` and `full_integration` fan-out on the resolved public revision;
land this public CLI before that private consumer. Unpublished PR/candidate proof
continues to build its own source, and pure Temporal compatibility does not wait
for a native image. A missing publication is an explicit release blocker, not
permission to bypass integration or consume its test budget compiling Rust.

The base image build runs `python3 --version`, `python --version`, `jq --version`, `rg --version`, `zstd --version`, `codex --version`, `codex app-server --help`, and `codex doctor --help` under the runner user, and the Docker smoke repeats the Python and ripgrep checks inside the final image before deploy while also proving `file`, `pdfinfo`, `pdftotext`, `pdftoppm`, and `qpdf` against the restored smoke PDF fixture.
Run `pnpm --dir apps/cloudflare test:e2e:runner-python:local` when you specifically want the actual final hosted-runner app image `PATH` proof for Python. It assembles the runner bundle, builds the same `linux/amd64` app-layer Dockerfile used by the Cloudflare container, starts the image with its normal entrypoint, waits for `/health`, then checks Python as the non-root `runner` user from immutable `/app` with the baked runner env. Run `pnpm --dir apps/cloudflare runner:docker:smoke` when you want the broader final-image native smoke. In addition to the existing command surface, that smoke restores a canonical synthetic memory document and invokes bundled `vault-cli memory show --format json` through Codex App Server from the restored vault working directory under the member-workspace permission profile. The disposable, networkless smoke relaxes the outer Docker seccomp profile so Codex can create its inner user namespace, matching the namespace capability available in Cloudflare's dedicated Linux VM. The nested Codex seccomp proof requires a native `linux/amd64` Docker host; AMD64 emulation on an ARM64 Docker daemon does not support that inner seccomp layer.

After first publish, make the GHCR runner base package public so PR CI can use
anonymous pulls without exposing package credentials to PR-controlled commands.

## Preview Staging Lane

The private protected-main workflow has one non-production target: `preview`.
It uses the same generated config, secret renderer, Wrangler deploy, lifecycle
application, and smoke owner as production, but attaches the existing GitHub
`Preview` Environment. Do not add a second Wrangler config or deploy workflow.

Before the first preview Worker deploy:

1. Make the Vercel `preview` target an isolated hosted-Web boundary. It needs
   its own database, crypto environment and keys, callback-signing keys,
   Temporal namespace/task queue, and any provider sandbox credentials used by
   the rehearsal. Use a stable preview URL whose hostname contains `preview` or
   `staging`. Keep production database, crypto, persistent computer profile,
   messaging routes, and provider credentials out of this target.
2. Configure the GitHub `Preview` Environment with the vars and secrets in this
   document. Use a Worker name and both configured R2 bucket names containing
   a `preview` or `staging` segment. `HOSTED_CRYPTO_ENV` must be `preview`.
   `HOSTED_WEB_BASE_URL` must be the isolated preview origin and
   `HOSTED_WEB_PRODUCTION_BASE_URL` must be the production origin used only for
   the inequality guard. The Worker and Web origins must be distinct. If device
   sync is enabled, `DEVICE_SYNC_PUBLIC_BASE_URL` must be a public staging HTTPS
   URL on the same hostname as preview `HOSTED_WEB_BASE_URL`; its callback path
   is allowed, but a separate callback hostname is not.
3. Use ENAM for both staging buckets. Issue the direct-R2 key against the
   canonical buckets and apply the checked-in lifecycle rules before stateful
   use. Preview has no OC binding or retirement role.
4. Dispatch from protected `main`:

   ```bash
   gh workflow run deploy-cloudflare-hosted.yml \
     --repo cobuildwithus/murph-cloud \
     --ref main \
     -f environment=preview \
     -f sync_worker_secrets=true \
     -f deploy_worker=true \
     -f container_rollout=immediate \
     -f live_model_turn=false
   ```

The workflow derives
`HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT=preview` from the selected target.
Preflight runs before artifact rendering, secret sync, lifecycle changes, or
Worker deployment and rejects a mismatched crypto/OIDC context, unscoped
Worker or R2 name, non-staging Worker/Web origin, production Web alias, local
or private-network origin, private-network DNS resolution, Worker/Web
self-routing, or a device-sync callback whose hostname differs from hosted Web.
Preview deploys never run
the paid live-model deploy smoke; endpoint, managed-container, runner-bundle,
assistant CLI, and immediate direct-R2 smoke still run.

If the isolated Vercel preview boundary is incomplete, stop before dispatch.
Pointing the preview Worker at production Web or copying production stateful
secrets is not a bootstrap shortcut.

Normal worker deploys apply the checked-in lifecycle rules before `wrangler deploy`. When you need to repair or verify the bucket lifecycle separately:

```bash
pnpm --dir apps/cloudflare r2:lifecycle:apply
```

That command reads `CF_BUNDLES_BUCKET` and `CF_BUNDLES_PREVIEW_BUCKET` and applies the checked-in execution-transient rules to whichever of those buckets are configured.

## Deploy

For the normal direct path:

```bash
pnpm --dir apps/cloudflare deploy:worker
```

That command:

- runs deploy preflight inside the apply step before artifact validation and upload
- renders the deploy config and worker secrets payload
- assembles the runner bundle, building and packing the runner workspace closure with bounded parallelism (`MURPH_RUNNER_BUNDLE_BUILD_CONCURRENCY` defaults to `1`; `MURPH_RUNNER_BUNDLE_PACK_CONCURRENCY` defaults to `4`); runner-specific CLI and Health Commons tarballs keep the deployed `murph` / `vault-cli`, compact protocol artifacts, compact biomarker desired-direction projection, and compact Goal index without the public npm package's nested bundled workspace payload or other web-only Health Commons artifacts
- prepares the stable native runner base image with Docker's local cache; production deploy paths force that build from source, while hosted-local E2E lanes may reuse the GHCR-published runner base image when the source fingerprint matches the current checkout
- publishes the compatible Worker through Wrangler version commands, proves the isolated artifact behavior, and updates the serving image through native gradual rollout by default; explicit immediate and Worker-only releases use the same guarded owner

Deployment configuration gives member runner applications 1,200 seconds of
connection-age grace (twice the default ten-minute conversation idle TTL). Over
the week before this change, every rollout-stopped member shell was younger than
20 minutes. The deploy CLI requests one 100-percent step, and Wrangler config
carries no step plan. Grace can apply again at each step, so multiple steps can
multiply the wait. The separate SIGTERM checkpoint/drain path is unchanged.
Pristine standby preparation remains enabled during the mixed-image window. The
isolated `DeploySmokeRunnerContainer` keeps zero grace. The private workflow's
`container_rollout` input defaults to gradual. Immediate stages zero member grace
for hotfixes and releases whose old shells must be gone quickly. A pending
candidate can only be retried in the mode that staged it, because grace is part
of its execution identity. Both image modes can interrupt a selected process and
require recovery.

Apply changed grace only from a stable release: grace is part of the admitted
execution identity, so an existing pending candidate must finish through its
exact retry path before changing that target. Worker-only releases and retained
applications preserve their observed native grace, image and resources.

After an authorized full rollout, verify the staged native grace on the serving
application (retained applications keep their observed grace), completed matching rollouts, and post-promotion smoke with
the promoted Worker context and configured standby target. Measure standby loss
through restored ready inventory, including refill after promotion; compare like
rollout modes and observe checkpoint failures, shutdown rejections and recovery.
Grace lengthens a gradual rollout by up to 20 minutes whenever a young shell,
including a fresh standby, is running. Measure interrupted warm shells as rollout
`shutdown_signal` checkpoints followed by a member message within the idle TTL,
not as cold turns that overlap a deploy window.

Worker replacement is checkpoint-safe at the runtime fence rather than through rollout timing alone. The snapshot-session handshake has one six-second total deadline; the runtime starts its first exact durable upload-session heartbeat immediately after that response, then keeps serialized attempts on a two-second start-to-start cadence throughout publication. `UserRunner` retains the fence and retries after one second only for that exact attempt and lease generation while its heartbeat is less than 10 seconds old and completion is absent. Successful foreground preemption bypasses this preservation and stops heartbeat liveness before detached cleanup. After Web accepts the checkpoint, the runtime stops heartbeating and best-effort marks completion; marker failure falls back to stale-heartbeat expiry. Other starts remain immediate; live snapshots have no artificial publication deadline, while a dead runtime can defer replacement for the 10-second liveness window plus at most one additional retry interval (one second) after its final heartbeat.

A successful invocation also sends its exact result, attempt, and generation
from the container process through the existing bound internal runner-control
route after the entrypoint has cleared invocation wake and abort pointers,
decremented active work, and cleaned request transport. `UserRunner` remains the
sole durable completion authority and applies its existing write-fence
compare-and-swap; this lets completion survive a `RunnerContainer` Durable
Object activation reset without admitting a successor while the process still
reports busy. The ordinary outer result remains the normal completion path,
stale or duplicate receipts are no-ops, and structured receipt outcomes are
`recorded` or `not_recorded`. The one-second best-effort receipt cannot change
the completed result and adds no poller or recovery queue.

After the exact compare-and-swap wins, `UserRunner` also best-effort notifies
the exact existing runner-container name with attempt, generation, and user
identity only. The container accepts either notification/result arrival order
in memory. The successful result is the sole owner of an interaction generation
captured at invocation admission; the notification carries identity only. The
container rechecks that generation and the existing warm-lifecycle guards, and
may stop a terminal idle shell immediately. Missing mixed-version RPC support,
activation reset, mismatch, uncertainty, retained warmth, active work, or a
near wake falls back to the unchanged `sleepAfter` timer. This additive RPC has
no deployment variable, durable queue, or second completion owner.

The first deployment that introduces the container-process sender must use
`container_rollout=immediate`. Worker code is available before its new container
image, so a new process can safely reach the new route; an old process has no
reset-safe sender once its disposable Worker activation is replaced. Immediate
rollout closes that one-way mixed-version window. After managed-container smoke
reports the candidate runner-bundle fingerprint, subsequent compatible deploys
may return to the normal rollout policy.
During gradual rollout, Worker code and runner container state may disagree for the rollout window. A newly deployed Worker version can handle provider egress or internal-host traffic from an already-running warm runner process whose bundle, process env, or provider-credential shape was created before the deploy. Treat this as expected rollout behavior, not proof that traffic is reaching an old Worker version. Any PR that changes a Worker/container contract, runner env shape, hosted provider credential, internal host route, parser/toolchain path, or bundle-owned runtime assumption must document the compatibility window in its PR description and final `DEPLOYMENT CONCERNS:` handoff: whether old containers can safely talk to new Worker code, whether new containers can safely talk to old web/control-plane code, whether `container_rollout=immediate` is required, and which deploy-smoke or Workers Observability checks prove the fleet has converged.

The Junction scalar-timeseries continuation cutover is runner-only and requires
`container_rollout=immediate`. The preceding production bundle could persist a
canonical v1 `{v,a,i}` resource envelope in a hosted wake hint or local
`device_job`; the compatible runner validates that exact envelope, projects
only `a` into the existing scalar resource coordinate, and writes scalar
successors. It does not restore phase or completed-resource state. Require
managed-container smoke to report the compatible runner-bundle fingerprint
before considering the fleet converged. Once any scalar successor has been
written, that bundle is the rollback floor because the preceding runner cannot
read the scalar shape. Keep the narrow v1 reader until separate aggregate proof
shows no retained hosted wake hint or local device job can contain the envelope;
without that proof, retain the reader rather than adding a migration or another
state owner. Vercel/Web has no deployment ordering dependency for this cutover.

The non-expiring Starter plan-usage schema was a bidirectional hard cut between
Web and the runner bundle. Its production rollout is complete: compatible Web
and Cloudflare code from the same current public `main` deployed without an
intentional Render or execution pause, the protected Cloudflare workflow used
`container_rollout=immediate`, managed-container and live-model smoke proved the
new runner, and the post-deploy contract-migration workflow applied the
migration after its declared drain.

Do not remove `HOSTED_EXECUTION_CONTROL_URL` for a future plan-usage rollout.
The value also authorizes privacy, export, media, and account-deletion paths, so
removing it is not a route-scoped runtime-start pause and would disable
unrelated operations. The migrated ledger is now a forward-only floor: repair
or redeploy a compatible current Web/runner pair. Neither pre-Starter plane is
a resumable target against the migrated database. The one-time legacy Stripe
object drain is complete; the remaining delayed-event compatibility and final
removal gate are owned by `agent-docs/product-specs/starter-usage.md`.

The accepted group-message participant rollout is Web-first. Deploy the Web
release that accepts both new exact `groupRequester` / `participant` evidence
and the legacy mailbox / self-opt-out fallbacks before deploying the Worker and
runner that send only the new fields. Roll back Worker/runner first. After
managed-container smoke proves the new runner fingerprint and all warm old
runners have drained, the legacy Web-only fields may be removed in a separate
contracting release. This order also covers optional group-speaker provenance:
old runners may leave owner-contact labels unnamed when new Web emits the
additive source field, but conversation and exact participant authorization
remain available. After convergence, smoke one profile-name label, one
unverified owner-contact label, and one participant-scoped action selected by
an opaque accepted-message ref.

Member-reported daily metrics add the
`health.daily-metric.reported` Web producer to that existing exact-participant
path. An old runtime quarantines this kind and can stop its ordered system lane,
so this release is consumer-first:

1. Deploy Cloudflare and the runner with `container_rollout=immediate`. Do not
   deploy Web until managed-container smoke reports the exact new runner-bundle
   fingerprint and the immediate rollout has converged across eligible runtime
   targets.
2. Deploy Web, then run one synthetic granted `steps-days.v0` correction. The
   action must return `accepted`; the member's system-lane consumed counter and
   workspace checkpoint must advance; a later exact-scope `read_shared` must
   retain the device record and add one `Manual` record. Confirm aggregate
   runtime evidence contains no `unsupported_kind` route and no unconsumed
   `health.daily-metric.reported` item behind its system-lane counter.
3. The first Web producer enablement or imported report makes this exact
   contracts/query/runner bundle a hard rollback floor. The canonical
   observation permanently retains the strict `qualifiers` field and its
   mailbox causal sequence after the transient mailbox item drains. Web may
   roll back first to stop new reports, but never roll the runner below this
   floor afterward; forward-fix on this bundle or newer. A pre-floor runner can
   reject the persisted event while scanning the vault and cannot preserve the
   report ordering during projection rebuild.

If the post-commit signal fails, keep the accepted mailbox write and let the
existing scheduled `/api/internal/device-sync/recovery-sweep` handoff select and
signal the exact pending item. For a bounded manual repair, keep or redeploy the
compatible runner, roll Web back to stop new production, invoke that existing
recovery sweep once, and verify the system-lane counter advances before
redeploying Web. Do not delete the item, edit a mailbox counter, send an
unrelated member message, or add another repair queue.

After a Web rollback, keep the exact compatible runner fingerprint and prove
one existing meal-photo import, one ordinary conversation, and one projection
rebuild against a vault containing a consumed report. The Manual correction
must remain authoritative, existing canonical imports must still scan the
strict event ledger, and restoring compatible Web must require no event rewrite
or migration. Mailbox drain is progress evidence only; it never relaxes this
persisted-state rollback floor.

The scheduled Linq authority release has a Web-first hard gate. Deploy and
verify Web's concrete-target/directness response before deploying Cloudflare
with `container_rollout=immediate`. After that deploy, runner admission rejects
and restarts a warm runner whose bundle fingerprint is stale; require managed
container smoke to report the expected new fingerprint before considering the
fleet converged. A new runner against old Web fails closed and retries before
model or provider work, but a misordered or slow rollout can exhaust the bounded
retry window and let an occurrence expire. Keep the new Web response as the
rollback floor while the new runner is active. If rollback is unavoidable,
roll back Cloudflare first, prove the old runner fingerprint, and only then roll
back Web; this restores the prior cron failure risk, so a forward fix is
preferred. After convergence, smoke one personal scheduled reminder and one
group automation, and confirm there are no new
`ASSISTANT_LINQ_ENGAGEMENT_ASSERT_UNAVAILABLE` or
`ASSISTANT_LINQ_AUDIENCE_AUTHORITY_UNAVAILABLE` failures.

The activity/workout semantic-marker rollout is producer-first and has no
feature flag. Deploy its compatibility release to Web before Cloudflare so Web
preserves the optional markers in encrypted share snapshots. Then deploy
Cloudflare with `container_rollout=immediate`, prove the new runner fingerprint,
and confirm a canary projection contains `broad-movement` activity and
`canonical-workout-day` workout records. Use `/ops/runtime-maintenance` in its
existing bounded batches to wake every current checkpointed grantor, retry
failures, and verify with aggregate evidence that all current activity/workout
snapshots were replaced after cutover. Readers remain legacy-compatible during
this drain. Deploy exact-marker rejection only as a separate consumer release
after the legacy count is zero. Do not replace this sequence with a rollout
flag, read-triggered member fanout, polling, or another backfill owner.

The first automatic meal-photo release must deploy Cloudflare Worker and runner support with `container_rollout=immediate` and pass managed-container smoke before enabling or deploying the web producer that appends `meal-photo.captured`. The first runner bundle that parses and imports that mailbox kind is the rollback floor while any meal-photo item can remain retained; do not roll below it independently. The web-to-Worker staging/deletion routes are additive, so the new Worker may safely precede web. After deployment, verify the runner-bundle fingerprint and absence of hosted mailbox parse failures before exercising the physical-device opt-in/upload smoke.

Shared preference causal writes are hard-cut. Web always emits sparse deltas,
Settings always exposes personality controls, and the runtime forwards only the
terminal input id from a locally revalidated bounded exact-successor provider
batch. The Web callback accepts no numeric sequence fallback: inside the
mutation transaction it resolves the callback member and keyed assistant-input
lookup to one live conversation-lane row, then derives that row's canonical
sequence. The retired direct-vault causal-sequence action and legacy snapshot
producer path stay deleted. Keep Web at the hard-cut floor during any runner
rollback. Deploy behavior-changing consumer updates with
`container_rollout=immediate`, prove the runner fingerprint, and smoke Settings
and conversational changes to the same field so the later accepted intent wins
in both the Web projection and canonical vault.

The first production release that writes `murph.inbox-capture.v2` records or
`parser-result` assistant-input evidence must use
`container_rollout=immediate`. Once either durable shape has been written, that
release is the runner rollback floor: do not deploy an older runner that lacks
both readers. An incident rollback may move web or Worker code independently
only while the runner bundle stays at or above that floor. Before enabling
traffic, require managed-container smoke to report the new runner-bundle
fingerprint; afterward, smoke one capture, projection rebuild, and assistant
candidate scan so both durable readers are proved on the deployed bundle.

Approval-outcome mailbox wakes are unconditional. Keep Web at the permanent
read-route floor or newer while compatible runtime or pending approval work can
depend on it, and do not roll Cloudflare/runner below the first bundle that parses
`runtime.pending-effects-reconcile-requested`. System-lane lag records import
progress only: the imported wake may remain pending in
`hosted-system-mailbox.json` and in a committed hot workspace snapshot after lag
reaches zero. Roll back to that compatible bundle or newer, or forward-fix. A
below-floor rollback needs a separate migration and proof covering server rows,
imported local pending items, committed snapshots, and in-flight producers;
zero lag is not sufficient. Removing the web floor also requires a
separate migration or forward runtime that removes the read-route dependency.

Environment completion uses the existing generic model-free system-mailbox
frontier and introduces no special deployment order or container rollout mode.
Old Web continues using the default owner; if new Web reaches an older runner
first, the unrecognized Environment row stays durable until a compatible runner
arrives. No mailbox schema, persisted runtime mode, Temporal patch, or data
migration creates a rollback floor. Production may still require
`container_rollout=immediate` for an independent active platform migration; that
is not a requirement of Environment scheduling. After both sides converge,
complete one Environment interview while a foreground reply is active and
verify the answer reaches Browser Vault without mailbox parse errors or a model
request.

Archived integration-ingest amendment receipts are a runner-bundle restore format change. The first production deploy that can emit `allowArchivedIntegrationIngestAmendment` hosted canonical write receipts must deploy Cloudflare/runner with `container_rollout=immediate`; Vercel/web has no ordering dependency for that change. Gradual container rollout is unsafe for the first deploy because warm old runner bundles can still restore a workspace checkpoint that carries a legacy or interrupted receipt-log ref without preserving the archived-amendment flag. New idle checkpoints snapshot the canonical vault state and omit pending receipt-log refs from committed workspace status, so the rollback floor only applies if a production workspace already has a committed archived-amendment receipt-log ref. After deployed managed-container smoke reports the new runner-bundle fingerprint, later ordinary deploys may return to gradual rollout. Post-deploy checks: run managed-container smoke and inspect hosted runtime restore logs for archived-ingest append-base mismatch or `INTEGRATION_INGEST_SHARD_ARCHIVED` errors.

Automatic event-ledger archive creation is a runner-only activation of the already-deployed dual-format reader contract. Deploy Cloudflare/runner only after every active reader bundle is at or above the gzip-capable release, and use `container_rollout=immediate` for the first writer activation so no older warm runner can restore a newly compressed workspace. Vercel/web has no ordering dependency. Once production contains any event `.jsonl.gz`, keep that reader release as the rollback floor; a below-floor rollback requires a compatible lossless conversion back to plain JSONL or a forward fix. The pass is reversible before raw removal, aborts on foreground wake, and converges on later idle checkpoints from the remaining plain months. Post-deploy, prove the deployed runner fingerprint, inspect aggregate event-archive counts and `event_ledger_archive_failed` warnings, and confirm one naturally idle workspace publishes a smaller valid snapshot without delaying a new inbound wake.

Before the private production deploy job attaches the GitHub environment, protected-main-only predeploy gates run the Linq delivery hosted-local E2E against one immutable public Murph revision and the private worker. Worker deploy runs also run a runner smoke gate, which assembles the runner bundle from that revision, prepares the stable base image, then runs `pnpm --dir apps/cloudflare runner:docker:smoke:prepared-base`. The required public `Release checks (ubuntu)` job owns the Cloudflare unit, Workers, and container-helper suites for that revision. Reminder, foreground, and Codex cache-prefix journeys run in the private nightly proof, not before each deploy. That smoke builds the app smoke image, overlays test entrypoints into an isolated `.deploy/runner-smoke-bundle/`, and executes the hosted runner inside Docker without production secrets.
The private workflow's explicit immediate path may skip the slower E2E and runner smoke gates only while retaining the protected-main hosted Codex auth regression with `MURPH_RUN_HOSTED_CODEX_AUTH_E2E=1`; normal production dispatches keep the full gates.
The production deploy job verifies both protected-main checkouts, assembles and validates `.deploy/runner-bundle/`, and prepares the stable native base image in the same job for every Worker deploy. Build steps do not receive production secrets. The job then renders env-specific deploy config and Worker secrets, dry-runs the generated Wrangler deploy bundle, deploys directly with Wrangler, and runs deployed endpoint smoke. Render-only workflow runs skip the runner build.

Gradual deploys run managed-container smoke with a longer retry window so Cloudflare has time to surface a container running the newly deployed version and expected runner-bundle fingerprint. The direct-R2 deployed smoke still runs only for `container_rollout=immediate`. The normal deploy path also proves the runner image with the protected-main runner smoke gate before the production environment attaches.

## Smoke

`pnpm --dir apps/cloudflare deploy:smoke` validates only the surviving execution-plane surface:

- `GET /`
- `GET /health`, including the canonical effective standby mode when the deploy
  workflow supplies an expected mode
- if `HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER=true`, one signed `POST /internal/deploy/container-smoke` that waits until the Cloudflare-managed runner container reports the expected runner-bundle fingerprint and assistant CLI surface hot-path schema proof
- the managed-container runner smoke also proves the native
  `murph-group-read` profile enforcement used by Assistant Ask:
  intended root reads succeed while writes, `.runtime/**`, `.codex/**`, environment
  files, other roots, inherited shell secrets, and tool network are denied
- if `HOSTED_EXECUTION_SMOKE_DIRECT_R2_PRESIGNED_PUT=true`, a managed-container smoke uploads a deterministic payload through a direct R2 presigned `PUT`, verifies it through the Worker R2 binding, and deletes the object
- if `HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN=true`, the managed-container smoke runs one real `gpt-6-luna` turn via `codex exec` inside the deployed container through the Worker OpenAI egress intercept
- if `HOSTED_EXECUTION_SMOKE_USER_ID` is configured, one authenticated `GET /internal/users/:userId/status`

The GitHub deploy workflow enables `HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER` for every Worker deploy and sets a longer managed-container retry window for gradual rollouts. It enables `HOSTED_EXECUTION_SMOKE_DIRECT_R2_PRESIGNED_PUT` only when `container_rollout=immediate`, and `HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN` per the `live_model_turn` input (default on).

When standby mode is `shadow` or `allocate`, the initial signed container smoke
asks the candidate-release global coordinator to maintain inventory and reads its
canonical state. It requires the effective number of distinct ready slots and
no pending preparation (`HOSTED_EXECUTION_STANDBY_TARGET`, default two, during
active hours, or `0` during the `01:00`–`06:00 America/New_York` quiet window).
Incomplete inventory returns a retryable failure before
starting the container probe. The response exposes only counts and release-match
metadata; it never returns slot names or claims a slot. The CLI requires this
proof when the expected mode is enabled, using the same effective target
resolver. This proves a ready inventory snapshot; the migration checks
above still own failed preparation recovery, drain, foreground allocation and
background exclusion.

Each smoke attempt is one signed request that starts one container and runs every
enabled check in it, including the live model turn. A request that fails before
the model turn finishes (inventory not ready, container never started, stale
bundle) is retried in a fresh container. A model turn that ran on the expected
bundle and failed ends the smoke at once.

Regardless of cached ready inventory, the initial smoke prepares and retires one
synthetic unbound slot in the actual candidate namespace. Preparation returns its
attested image pair; smoke requires the exact candidate pair (or active pair when
stable), rejecting missing attestation from an older Worker. Retirement is awaited
on success and failure. This fresh proof is independent of cached coordinator
rows and the separate smoke application; neither proves the serving candidate
image on its own. The artifact-only phase does not touch serving inventory.
If this phase rejects a newly staged candidate, the publisher creates a fresh
Worker version that clears that candidate and retains the active runner. The
deploy still fails. An exact retry of an existing candidate preserves its
record because an earlier attempt may already have started the native rollout.

Optional smoke env:

- `HOSTED_EXECUTION_SMOKE_WORKER_BASE_URL` to target a non-default public Worker URL
- `HOSTED_EXECUTION_SMOKE_USER_ID` to enable the authenticated status check
- `HOSTED_EXECUTION_SMOKE_OIDC_TOKEN` or `VERCEL_OIDC_TOKEN` for authenticated status auth
- `HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER=true` to run the deploy-signed managed-container health/fingerprint smoke
- `HOSTED_EXECUTION_SMOKE_DIRECT_R2_PRESIGNED_PUT=true` to extend the managed-container smoke with the direct R2 presigned upload check; requires `HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER=true`
- `HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN=true` to extend the managed-container smoke with one real `gpt-6-luna` turn; requires `HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER=true`
- `HOSTED_EXECUTION_SMOKE_VERSION_ID` to pin smoke requests to a version in the active deployment; the deploy workflow passes the freshly deployed version
- `HOSTED_EXECUTION_SMOKE_EXPECTED_STANDBY_MODE` to require `off`, `shadow`, or
  `allocate` from that exact Worker version; omission or mismatch fails the
  deploy before its summary is published. In GitHub Actions, the current smoke
  emits a boolean capability receipt so an older public smoke implementation
  that ignores this check cannot pass the private deploy workflow.
- `HOSTED_EXECUTION_SMOKE_RUNNER_MAX_ATTEMPTS` and `HOSTED_EXECUTION_SMOKE_RUNNER_RETRY_DELAY_MS` to override the managed-container rollout wait
- `HOSTED_EXECUTION_SMOKE_RUNNER_MAX_WAIT_MS` to bound that wait by wall clock (default 20 minutes). The Node smoke client disables its dispatcher's implicit response-header and response-body timers for this long-running request and applies this wall-clock budget as the explicit abort deadline. Keep it under the deploy job timeout: the attempt ceiling alone can outlast the job, which makes a non-converging rollout surface as a cancelled job with no reason instead of a named smoke failure. Each attempt addresses its own smoke Durable Object, so retries get a fresh container instead of re-reading one pre-rollout container for the whole run.

If neither managed-container smoke nor `HOSTED_EXECUTION_SMOKE_USER_ID` is configured, smoke stops after the public banner and health checks.

## Retired member shell-prewarm transport

The supported rollout starts from the unified fleet cutover: Web has retired
typing, message-routing, and instant-start shell hints, and Worker and container
receivers already treat them as no-ops. Confirm deployed source ancestry and
the existing unified fleet rollback floor through the normal release evidence;
this source contract does not establish current deployment or rollback eligibility.

The member-specific HTTP endpoint now returns 404, and the control client plus
UserRunner and RunnerContainer prewarm RPC methods are removed. A delayed older
Web request may fail, but its best-effort helper catches that optional failure
without rejecting durable mailbox signaling or the post-Temporal direct ensure.
No queued hint is replayed or converted into runtime work. Memberless standby
preparation and normal admitted ensure-processing remain unchanged.

Exact legacy stop targets retain
their recovery and deletion paths. This deletion writes no new persistent format
and introduces no additional persisted-state rollback floor. Container identity,
namespace recovery, and rollback constraints remain those of the unified fleet
migration above.

## Container Operator Access

## Operator task rollout

Deploy the runner/Worker first so it accepts operator prepare responses without
the obsolete disclosure field and contains `executeOperatorDiagnostic` plus its
native read-only profile. Then deploy Web, which stops returning that field.
Old Web is compatible with the new runner; new Web is not compatible with the
old runner, so the new runner becomes the rollback floor after Web deploy.
Post-deploy, run one synthetic diagnostic that must correlate `.runtime` and
hosted Codex session evidence without changing either root.

Wrangler SSH is intentionally disabled for both runner Container classes. The
checked-in scaffold and generated deploy config must set `ssh.enabled` to
`false`, contain no `authorized_keys`, and expose no environment input that can
re-enable the capability. This explicit setting is required because Cloudflare
enables Wrangler SSH by default.

Keep `containers_pid_namespace` enabled independently of SSH. Murph's current
compatibility date predates Cloudflare's default for isolated Container PID
namespaces, and removing the flag would change process topology and widen
`/proc` visibility rather than merely remove operator access.

Use bounded structured runtime logs, Durable Object status, Container
application and instance inventory, and the managed deploy smoke for production
diagnosis. Do not add an operator shell or per-deploy SSH key escape hatch.

## Retiring pre-v2 live workspace restore

Deploy the runner removal only after the canonical workspace pointer inventory
contains no pre-v2 refs and all current snapshot writers produce v2. These gates
were checked before the removal; repeat them if the deployment baseline changes
to a legacy writer. No migration, backfill, or object deletion accompanies this
release. Current and older v2 writers can coexist during a gradual rollout; Web
and Worker require no ordering change. A null pointer remains bootstrap state.

This cleanup requires a v2-capable reader and v2-only writer at the rollback
floor; all stricter existing fleet and receipt-format rollback floors still
apply. This release does not permit a pre-v2 writer rollback or direct restoration of a
pre-v2 backup pointer. Such a recovery requires a separately reviewed conversion
path before publishing the pointer. Reverting this code removal alone adds the
old reader without changing stored data.

Keep legacy ref decoding, Durable Object orphan candidates, legacy object and
artifact cleanup, canonical write receipt recovery, and the omitted
`replacedSnapshotRef` fallback for older v2 snapshot-session producers. Canonical
pointer drain does not prove those independent stores empty. After rollout,
confirm normal managed-container smoke and supported v2 cold restore/checkpoint
behavior; an unsupported-ref rejection means the pointer/writer gate failed.

## Private weekly game images

This owner is separate from encrypted assistant/meal media. New game uploads use
`GAME_IMAGES.hosted`, provider-generated UUIDs and `requireSignedURLs: true`.
The current binding signs server-side with explicit `expiresIn: 300`, so no new
API or signing secret is needed in Web, the app or this Worker. See the official
[hosted binding](https://developers.cloudflare.com/images/storage/binding/) and
[private delivery](https://developers.cloudflare.com/images/optimization/hosted-images/serve-private-images/)
contracts. A paid Images plan with storage is a deployment prerequisite. Confirm the
account has a working default signing key by exercising the binding; keep that
key in Cloudflare, never copy it into a local environment or app configuration.

The generated production and local configs both bind `GAME_IMAGES`. The hosted
deploy entrypoint reads account variants before Worker upload and again before
activation; it fails closed if any variant bypasses signatures or any required
rendition is missing or unsafe. Its existing hosted Cloudflare token needs
**Images Read** permission. This preflight only reads configuration; it does not
provision variants, change existing assets, prove a paid plan/signing key, or
prevent later dashboard changes. Keep account configuration changes subject to
the same private-delivery checks.

Before enabling the new Web writer, provision these account variants. Use these
alphanumeric provider IDs exactly; hyphenated names are rejected by Images:

| ID | Width / height | Fit | Metadata | Never require signed URLs |
| --- | --- | --- | --- | --- |
| `gameface` | 240 / 240 | crop | none | false |
| `gamethumb` | 480 / 640 | crop | none | false |
| `gameavatar` | 600 / 600 | scale-down | none | false |
| `gamephoto` | 1600 / 1600 | scale-down | none | false |

Faces use `face` (`gameface`); photo previews use `thumb` (`gamethumb`).
The photo crop matches 3:4 history frames, preserves enough vertical detail
for landscape sources, and covers expanded frames on the unfolded display.
Rendered cards use uncropped `avatar` or `photo`. Provision both new variants in the
bound account through an authorized Cloudflare operator before deploying the
Worker that accepts `thumb`, then deploy Web's history signer. With the intended
account selected in the authenticated `cf` profile, the manual provisioning step is:

```bash
cf images variants create --id gameface \
  --options-width 240 --options-height 240 --options-fit crop \
  --options-metadata none --never-require-signed-urls=false
cf images variants create --id gamethumb \
  --options-width 480 --options-height 640 --options-fit crop \
  --options-metadata none --never-require-signed-urls=false
```

`scripts/deploy-game-images.ts` only validates these account variants; it is
imported by `deploy-worker-version.cli.ts`, not a standalone provisioning CLI.
The hosted command below runs that validation before upload and activation,
after deploy artifacts are prepared:

```bash
pnpm --dir apps/cloudflare deploy:worker:apply -- --config ./.deploy/wrangler.generated.jsonc
```

Production deployment belongs to private `cobuildwithus/murph-cloud`'s
`deploy-cloudflare-hosted.yml`; this repository's `.github/workflows` has no
production Cloudflare deploy workflow. Do not run a production deploy locally.

If Web arrives before the accepting Worker, history catches each failed `thumb`
delivery and retains the stable media URL without a signed delivery; the app can
still request `variant=avatar` from the media route. Existing `avatar` and `photo`
requests remain supported. An accepting Worker without `gamethumb` provisioned
is not safe: signing need not detect a missing CDN variant. The deploy preflight
requires all four renditions before allowing that Worker to serve.

Inspect **all** variants in the bound account: any `neverRequireSignedURLs: true`
variant bypasses image-level privacy, even if this app never signs that variant.
Use an account without such variants; do not silently change unrelated public
assets. Verify a synthetic uploaded image returns 403 unsigned for every variant,
200 with a valid capability, and rejects an expired or modified signature. Verify
JPEG/HEIC ingestion, all three rendition dimensions and absence of EXIF/location.
Cloudflare supports HEIC input; delivery negotiates a supported output format.

Deploy Worker/binding/variants first, then Web, then native. The Worker retains
old encrypted game routes for the deployed old Web; the new native client accepts
old-Web image bytes, and new Web proxies bytes for old native clients. New Web
requires the new Worker. Once new images are written, reverting Web loses access
to them; old encrypted game photos are intentionally not migrated. No new database
schema is required. Validate profile save/remove, locked/unlocked player reads,
concurrent duplicate upload, account deletion and airplane-mode app relaunch with
synthetic members before release. Local mocks are not proof of live CDN privacy.

In the existing R2 bucket, `game-image-uploads/<creator>/<random>.json` records
an admitted operation. The permanent account-deletion
fence lives at `game-image-deletions/<creator>.json`. Neither
stores user identifiers, bytes or signed URLs. Do not apply expiry policies to
these prefixes. Under the member's `hosted-game-media/objects/` prefix, game hash
keys retain their provider UUID and size until account deletion. Exclusive JPEGs
use `x/{uuid}` keys and pin the SHA-256 supplied to `game-images/stage`. The
owner-bound `DELETE game-images/purge` tombstones an exclusive key before provider
deletion. If deleting a confirmed-private upload that lost pointer election fails,
its receipt is released and the creator sweep removes the orphan at account deletion.
Creator tags derive from the existing opaque namespace plus the canonical
`CF_PUBLIC_BASE_URL` origin and allow deletion
to include unreferenced provider uploads. Distinct preview origins isolate creator
sweeps even when Workers share one Cloudflare account. Keep this origin stable
for the lifetime of stored images; changing it requires an explicit migration or
cleanup of the old namespace. Never point an isolated preview bucket at the
production origin.

Uploads inspect raster metadata through the Images binding before creating a
receipt, so invalid/unsupported image headers and invalid dimensions do not leave
pending uploads. Metadata inspection is not proof that every later provider
operation will succeed; uncertain upload outcomes still require reconciliation.

If an upload response is ambiguous, its receipt deliberately blocks account
cleanup. Preserve the existing deletion retry obligation. Reconcile through a
separately authorized hosted operator path: establish that the exact upload cannot
still complete, remove that receipt, then retry account deletion, which sweeps all
images for the opaque creator before acknowledging success. Do not infer completion
from elapsed time or clear receipts merely to make a retry pass. A provider outage
or missing binding must keep deletion pending. A normal successful upload removes
its receipt, and cleanup retries then complete without operator action.

### Terra chat-model rollout

Deploy the Terra-capable Worker and container image before building or promoting
the Web release that selects Terra. Before merging the release, preserve the
Vercel project's current ignored-build command and temporarily set it to
`exit 0`; confirm the setting so an automatic main build cannot run the reset
early. Deploy protected main through the private workflow with immediate
container rollout and the normal predeploy and smoke gates. After runtime
convergence, restore the prior ignored-build command and start the matching
main Web deployment. Holding only domain promotion is insufficient because the
migration runs during the Web build. The launch catalog supplement is pinned from the
OpenAI Codex catalog refreshed on 2026-10-26; it retains the native 500K context
window and uses the existing mixed Code Mode/Flex transformation. Existing
model entries remain native to the pinned CLI. The app-local Docker context
explicitly includes this catalog file.

The normal Web migration `20261026120000_reset_chat_models_to_terra` clears
existing private and synthetic group model overrides once. Null is readable by
old Web builds (their previous default applies until promotion), and the new
build resolves it to Terra for personal chats and Sol for all groups. Reasoning and other member state remain intact.
Finish compatible runtime rollout first; old runtime readers do not understand
Terra overrides. Verify current runtime image versions and aggregate requested
model counts after Web promotion. Reverting runtime support while Web selects
Terra is unsafe. Reverting Web changes the null default and cannot reconstruct
the deliberately reset preferences. New explicit model selections after the
migration remain governed by the ordinary subscription checks.

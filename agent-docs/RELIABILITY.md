# Reliability

Last verified: 2026-09-04

## Current Guardrails

Postgres runtime authority is owned by
[Hosted Postgres runtime ownership](references/hosted-postgres-runtime.md).
The finished migration gate and legacy namespace selection are removed.
Current product admission, delivery and native runtime safety rules remain.


- Linq `providerCreatedAt` / `lastReceiptAt` order terminal events; they are not
  delivery latency. `message.delivered` uses valid `data.delivered_at` (or legacy
  `data.message.delivered_at`), falling back to the event timestamp. The parser
  persists that normalized timestamp in existing sanitized event metadata.
  An exact active message's `deliveredAt` only refines earlier, even for stale
  events, without repeating terminal side effects. Child timing survives a later
  failure, but a multipart parent completes only when all required children are
  delivered, at the latest of their first-delivery times. Replacement acceptance
  clears the replaced child's timing; original receipts cannot cross that key
  boundary. Acceptance catches up latest status and minimum delivery evidence
  separately: one exact-key SQL aggregate and at most one conditional timing
  write per message (at most ten, sequentially), within the existing database-only
  transaction. No historical repair or provider request is added.

- Runtime-owned Linq replies with code `4001` and the exact reason
  `Message send failed` can make at most four replacement sends within three
  minutes of original acceptance (five total sends). Each replacement needs its
  own definitive failed receipt; acceptance alone never proves delivery.
  Other `4001` reasons, `4006`, missing receipts, and ambiguous dispatch remain
  closed because they may deliver late. Existing first-delivery evidence also
  denies a resend, even if a newer receipt reports failure.
  The existing delivery-message row owns count, immutable expiry, persisted due
  time, exact claimed message key, encrypted recovery context, and up to four
  blinded previous-message keys. Delays are 10/20/40/80 seconds with 80–100%
  jitter, measured after the failure is observed. A remaining-time check reserves
  the bounded GET/send budget. Expiry may prevent the full attempt count. This
  is a new-dispatch deadline anchored to the original recorded acceptance, not
  a guarantee of final delivery by that instant. A provider may still finish an
  already-accepted attempt afterward. Provider terminal-failure latency consumes
  the same window; five total sends is a maximum, never a target that extends it.
  A pointer-only Web Workflow wakes the row; it does not own send authority.
  Duplicate starts cannot move the due time or pass the parent-locked count/key
  claim twice. A durable step retry rechecks the permanent claim, so a crash or
  timeout after claiming never creates a fresh-key send. There is intentionally
  no automatic ambiguous-send recovery.
  Failure webhooks await durable admission before acknowledgement. Runtime
  acceptance also awaits admission to cover receipt-before-acceptance; normal
  successful callbacks do bounded database reads without provider work. A
  failed admission leaves the accepted identity intact and returns retryable
  failure; runtime accepted-delivery confirmation preserves its existing
  may-have-succeeded fence. The first admission atomically sets the legacy
  attempt timestamp, closing old one-shot writers during rollout. Previously
  consumed legacy attempts without new recovery state remain permanently closed.
  Existing hashed message receipt locks precede the delivery parent lock when
  recording acceptance. Exact attempt/key compare-and-set replaces the active
  child and matching scalar key, appends blinded history, and catches up any
  receipt that arrived before replacement acceptance. Old receipts map to the
  same logical delivery but cannot regress the current attempt. Replayed original
  callbacks cannot reset its active key. Multipart recovery replaces only the
  failed child and preserves the existing group receipt policy.
  Every dispatch checks current configured sender, exact route, consent-aware
  account access, line/chat egress and expiry, before retrieval and again under
  the parent claim lock. A newer runtime delivery already accepted in the same
  chat suppresses stale recovery; this is not a provider-level FIFO guarantee
  against another send already in flight. Provider GET has a three-second limit;
  POST has a five-second limit and SDK retries disabled. Each claimed attempt
  uses a deterministic new idempotency key after definitive terminal failure.
  Linq's send guide says a processed key returns the original response; its
  [4006 documentation](https://docs.linqapp.com/channel/imessage/error/codes/4xxx/4006/)
  explicitly says reusing the original key returns the stored failed message
  without sending. A transport replay of one attempt and a replacement after
  terminal failure are different operations. Do not change this rule based only
  on an ambiguous instruction to retry idempotently. The provider's suggestion
  to retry timeouts after a brief wait does not establish no-delivery certainty;
  this owner still excludes `4006` and all ambiguous POST outcomes.
  GET must match message, chat, sender,
  outbound direction and failed status without delivery/read evidence.
  Missing actual transport is valid for a definitive no-send. Preserve the
  retrieved original preference: explicit `iMessage` stays explicit; null or
  omitted preference remains omitted (the provider's automatic fallback policy).
  Explicit non-iMessage/unknown actual, receipt or preferred service stays closed.
  Service evidence belongs to the exact failed child, or the scalar only when
  no children exist; sibling and parent projections never grant authority.
  Text, native links and non-audio attachments preserve send semantics. Voice
  memos, app cards, missing content and unsupported shapes stay failed. Provider
  content is transient. Only chat/message identities are sealed with the member
  secure-box codec, bound to the delivery-message row, for pointer wake recovery;
  they follow delivery-row retention and are unusable past the retry expiry.
  Workflow errors are sanitized before journaling. Structured diagnostics retain
  finite classification, hashed correlation, attempt count and outcome, never
  provider bodies, attachment URLs or raw chat/sender/message identities.
  Retrieval and sealing are outside short database-only transactions. Reads are
  exact or chat-indexed and bounded to eleven children (oversize fails closed).
  No historical sweep or runtime queue is introduced. Apply the additive Web
  migration before deployment; no runtime deployment or historical resend is
  required. Workflow/CI validation and rollout remain separate release gates.
  Provider references: [4001 classification](https://docs.linqapp.com/channel/imessage/error/codes/4xxx/4001/),
  [protocol selection](https://docs.linqapp.com/channel/imessage/guides/messaging/protocol-selection/),
  [idempotency](https://docs.linqapp.com/channel/imessage/guides/messaging/sending-messages/#idempotency).

- Keep behavior deterministic and documented as the first modules are added.
- Prefer explicit failure paths and actionable errors over silent fallback behavior.
- A successful Vercel build is not production convergence. For the current
  protected `main` tip, the postdeploy gate fails if the configured production
  base still serves another commit or if any production custom domain resolves
  to another deployment id. It uses the exact deployment URL from the trusted
  Vercel status, follows the complete project-domain pagination, excludes
  branch/custom-environment domains, and repeats the full proof after the
  prior-function drain and immediately before contract SQL. The deployed commit
  must equal current `main`; stale or late events fail before database authority.
  The workflow remains non-concurrent so a stale event cannot cancel the valid run.
  The first production Web deployment containing the exact-deployment verifier
  is the postdeploy verification rollback floor because this workflow executes
  from the deployed checkout. A pre-floor manual retry fails closed on the
  missing verifier before database authority or SQL, and recovery must roll
  forward to the floor or newer rather than re-running an older base-domain-only
  workflow.
- The Linq production canary runs in nine weekly UTC calendar slots only after
  the actual current Vercel alias passes exact deployment verification and
  protected-main ancestry. Manual dispatch remains available for recovery. One
  fixed Photon identity starts a five-turn private iMessage conversation, and
  Murph's goal-proposal and acceptance replies must arrive in under forty
  seconds, and every other reply in under twenty seconds. The canary member's
  existing assistant-model
  preference selects GPT-6 Luna for its runtime turns without changing the
  model selected for ordinary members. That workflow remains the canary's
  latency owner: the Web reply-latency email monitor resolves the same configured
  identity through its canonical blind-index lookup and excludes its current
  member from both the initial health read and the pre-send recheck. The
  workflow is non-canceling and serialized; it tests the actual deployed
  revision even when main has advanced, then rechecks deployment identity. Before the first send, a dedicated
  fixed-target Web route clears only that identity's admission rows and fully
  pre-provider instant-reply claim, then invokes the canonical account-deletion owner.
  Completed delivery evidence is preserved, and any provider-entered or
  ambiguous claim blocks the reset. The route has no target input and accepts
  GitHub Actions OIDC under the shared verifier's fixed claims, with atomic
  one-time reset admission in the existing nonce store. The controller obtains
  a fresh token for every reset or status request, within the request deadline;
  a token failure never repeats reset or provider messages. Legacy static
  bearer acceptance lasts only while its Web environment variable is set
  (see Security and the live-provider canary rollout order). Provider, target,
  and Vercel credentials remain in their owning workflow steps; OIDC minting
  permission belongs only to the trusted production-canary job, and the
  journey emits counts and latency only. The final two turns save and read back
  one fixed synthetic goal. A read-only observer requires the current checkpoint's
  published replica and no pending conversation input, then checks canonical
  goal and distinct-ID counts. A reply alone cannot satisfy this outcome gate.
  Each observation allows the shared default runner quiet window plus two
  minutes for checkpoint publication (currently twelve minutes total).
  The workflow allows fifty-five minutes for reset, three observations, replies,
  setup, and deployment checks. Observation never relaxes the per-turn reply
  limit (forty seconds for goal-proposal and acceptance, twenty seconds for every
  other turn) or accepts stale/missing canonical evidence.
  Initial and final authority reuse active member access followed by the ordinary
  iMessage runtime access decision. Missing or outdated browser launch grants do
  not invalidate a messaging-only canary, but lost access, suspension, deletion,
  and explicit health-data withdrawal still deny observation. The observer never
  writes consent, and ordinary Browser Vault authority is unchanged.
  Exceptional outcome reads emit at most one best-effort Web `console.warn` with
  the fixed message `Hosted Linq production canary outcome read failed.` and
  a request-local `stage`: `member_lookup` selects the fixed identity;
  `initial_authority` / `final_authority` distinguish the two access checks;
  `initial_readiness` / `final_readiness` cover the local pending-input,
  workspace/freshness and post-decryption race checks (including identity recheck);
  `control_configuration`, `key_generation`, `session_request`, `session_parsing`,
  `decryption`, and `goal_counting` identify their respective existing operations.
  Stages identify where execution failed, not the exception's cause. Only
  `initial_authority` / `final_authority` add the closed `authorityFailureReason`:
  `access_required`, `member_suspended`, `consent_required`, or `other`. Inspection
  is strictly limited to a guarded local `HostedOnboardingError` instance check
  and exact `code` matching against `HOSTED_ACCESS_REQUIRED`,
  `HOSTED_MEMBER_SUSPENDED`, and `HOSTED_CONSENT_REQUIRED`. Foreign/lookalike and
  unknown errors, or failures during classification, yield `other`, which narrows
  no cause and does not imply a database failure. Only `session_request` adds
  `sessionRequestFailureReason`: `http`, `timeout`, `abort`, or `other`, plus
  `httpStatus` only for a helper-recognized HTTP error with a finite numeric own
  data status. The HTTP helper receives inert code/status data with the caught
  value's prototype, never its code/status getters or freeform server code.
  Timeout/abort use the native, brand-checked DOMException code accessor.
  `TypeError` and `SyntaxError` remain `other`: this boundary includes auth,
  fetch, JSON parsing and typed validation, so they do not identify a substage.
  Unknown/hostile values and failed classification yield `other`. Other
  non-authority stages remain completely uninspected. Raw errors, messages,
  stacks, causes, details, identifiers, refs, keys, payloads and goal contents
  remain excluded. The warning remains failure-only, with at most one warning
  per failed read. Classification or logging failure still yields the unchanged
  generic 503. For a bounded natural-traffic query, filter the last
  24 hours of Web logs by that exact message and return only counts grouped by
  stage and the applicable closed reason (plus finite HTTP status at
  `session_request`); do not invoke extra canaries, poll the endpoint, retry,
  wake or refresh to collect evidence.
  The outcome response's optional timing diagnostics are recent observations,
  never a proven failed-turn match. Empty and unavailable reads are distinct;
  multiple rows or truncation are ambiguous. Each observation marks incomplete
  milestones and age over two minutes separately. Ages use the server sample,
  and intervals outside zero through ten minutes are omitted, never clamped.
  Stage denotes the furthest populated boundary; runtime/provider-to-delivery
  time includes reply preparation. Instant welcome delivery origin bypasses
  runtime intervals even if its continuation later acquires provider milestones.
  After a slow or unavailable reply, the existing protected canary runner makes
  one input-free outcome GET with a three-second request/body deadline, validates
  its closed diagnostic shape and emits one content-free record. Older Web
  responses, malformed diagnostics and failed reads retain the original canary
  failure. Successful journeys emit no new diagnostic records; reply budgets,
  canonical outcome polling, reset count and sends are unchanged. This read
  never polls, retries, resets or resends to collect diagnostic evidence.
- Protected native iOS and Android hosted E2E controllers run in five staggered
  weekly UTC calendar slots and execute each admitted journey even when the same revision
  previously passed. Provider behavior can change independently of source.
  Manual recovery requires `refs/heads/main` and the exact current `main` SHA
  before protected environment work. Native source pins are committed with
  protected `main`, so source rotation advances that checkpoint.
  Fixed,
  non-canceling per-platform concurrency prevents overlap without admitting a
  waiter for every pull request or deployment event. The workflows are
  production-only and non-destructive, with no pull-request or
  deployment-status trigger and no arbitrary-branch manual admission. They
  keep controller admission separate from the deployed revision under test.
  iOS selects the current production alias, verifies protected-main ancestry and
  exact deployment, and retains dispatch-time equality. The Web SHA identifies
  production at dispatch; ordinary promotions during the long native health
  journey do not invalidate completed business assertions. The canary is not a
  per-commit acceptance status. Main advancing does not prevent iOS execution. Android still requires the production
  alias to equal the selected main revision and retries mismatches at the next slot.
- Protected native Android hosted E2E treats private workflow dispatch as an
  uncertain external effect. A timeout, network failure, ambiguous HTTP
  response, malformed successful response, or missing run id after the request
  may have been transmitted holds the live fence for the full admitted window.
  A valid receipt binds the returned run id to the reviewed Android SHA, polls
  only that run, and accepts success only from its terminal `workflow_dispatch`
  result. The protected controller refreshes its repository-scoped GitHub App
  installation token before expiry without releasing the existing lifecycle
  owner. A poll failure or bounded-wait expiry
  requests ordinary cancellation, then force-cancellation, and proves the same
  run terminal before shared identity or deployment cleanup. If cancellation
  or status cannot be attested, the controller keeps the destructive native
  live lock and all cleanup authority fenced until the dispatch lease, private
  job timeout, and terminal grace window prove no admitted run can remain
  executable. The current production canary uses a non-destructive identity
  lifecycle. See
  `agent-docs/operations/native-android-hosted-e2e.md`.
- Required Temporal compatibility is one public commit status backed by a
  trusted default-branch controller and the private owner's live Current and
  Ramping reader attestation over the bounded reconciliation fixture corpus.
  While the private standby guard remains, the reader set also includes the
  active legacy Render worker's exact live deploy revision. Final protected
  attestation re-reads the complete set and fails on identity or routing drift.
  This is a fixture-only pull-request gate: private CI never checks out or
  imports public pull-request candidate code. Irrelevant changes complete
  without private work. So does a relevant change whose producer fixtures
  equal the ones trusted `main` builds: the readers would parse the same
  bytes that every `main` commit already sends them at release admission, and
  the merge commit is admitted again before it deploys. The trusted
  controller makes that comparison before it mints any private credential,
  and a comparison that fails for any reason runs the full proof. Other
  relevant changes require the same current public head
  throughout selection and dispatch. The exact candidate producer runs in
  unprivileged public CI; the trusted controller sends only its bounded
  canonical fixture JSON and digest to private CI. Using the repository-scoped
  GitHub App token, it first
  resolves private `main` to an exact commit, validates the fixed
  `public-murph-integration.yml` workflow identity, revalidates the exact public
  PR head, and dispatches that workflow at `main` with returned run details. It
  accepts only the returned first-attempt run whose workflow identity and
  `head_sha` match the fixed workflow and pre-resolved private commit. The
  private proof digest binds public SHA, request id, the private-derived
  supported-reader digest, and producer digest; the public repository owns no
  private reader policy or private source dependency. Missing artifacts or
  dispatch identity, stale heads, incomplete pagination, duplicate or failed
  readers, skipped proof jobs, a mismatched digest, cancellation, or private
  failure cannot publish success. After successful run and job attestation, the
  controller re-reads private `main` and fails closed if it moved. Once dispatch
  returns a run id, the controller allows five exact-id reads over at most 60
  seconds for GitHub to make that newly accepted run visible; only `404` is
  retryable, and the controller never searches for or guesses a run. After the
  exact run is visible, uncertain polling or timeout cancels only that run,
  escalates to force-cancel only if ordinary cancellation does not make it
  terminal, and never searches for or cancels a guessed run.
  This pull-request fixture proof is candidate evidence, not deployment
  admission, and does not claim full application integration. After a relevant
  revision reaches public `main`, the exact-main producer and controller run
  again in `.github/workflows/temporal-web-deployment-admission.yml`. Vercel
  must configure its `Temporal Web production admission` job as a production
  Deployment Check so production domains remain on the prior deployment until
  the exact public commit passes against the then-current private `main` and
  live reader set. The same dispatch selects exactly the private integration
  manifest's foreground-priority lane, forces and observes
  `HOSTED_EXECUTION_STANDBY_MODE=allocate`, and returns one additional digest
  bound to the exact public SHA, private SHA, fixed lane, and the protected
  public environment's expected production Temporal target digest. The private
  workflow independently derives the live target and rejects mismatch before
  or after hosted proof, as well as any release request that is not current
  public `main` plus current protected private `main`. The public controller
  re-reads both branches before success; private protected attestations
  independently re-read every supported reader and both branch heads.
  The Vercel Git integration is the sole production deployment owner, and every
  `main` commit must create a candidate: no ignore command, local production
  upload, historical promotion, Instant Rollback, or force-promotion is part of
  the supported path. Recovery is a revert or forward-fix commit on `main`,
  which receives fresh admission before domains move. Ordinary Vercel access
  must not grant Full Production Deployment authority.
  This main-push boundary proves the reconciliation-facts wire contract and the
  production-shaped foreground/standby path, not arbitrary Web, Cloudflare, or
  worker behavior. Separately, after both
  revisions reach protected
  `main`, private unprivileged full-integration CI checks out the exact resolved
  public `main` revision, never an arbitrary public candidate, and emits an
  exact private-main/public-main candidate receipt. Protected release admission
  binds that receipt to both still-current main heads, exhaustive synthetic
  migration replay, the exact production target, and live reader routing before
  deployment can mutate production. Bounded replay of histories returned by
  Temporal Visibility is additional production evidence, not an exhaustive
  registry guarantee.
- Native iMessage nutrition-card delivery falls back to its already-derived
  ordinary text only after Linq definitively rejects the app-card request with
  HTTP 400, 415, or 422. Before that text enters the provider, the existing
  outbox atomically replaces the card with its text-only replay and persists
  the distinct stable provider key; an interrupted process therefore replays
  only that same text effect. Capability or route fallback freezes the same
  text-only replay under the original key. Once that transition commits, the
  effective text intent and key also own the current provider attempt and any
  authorized stale-direct-thread materialization; the pre-transition card
  request is no longer recovery authority. An inbound auto-reply carries its
  trusted provider reply thread once as binding delivery; the opaque
  conversation locator is not a provider target, and a duplicate explicit
  target must not change the route kind. Active-turn admission preserves that
  binding while updating only accepted-message and idempotency context. Native
  reply and reaction authorization rechecks the accepted event against the same
  thread binding, so deleting the duplicate does not remove those tools or
  change the provider contract. A capability-check exception or definitive
  app-card rejection writes one bounded warn entry to the durable hosted
  runtime log before the existing text recovery, because container
  stdout/stderr never reaches a queryable sink; an ordinary `available: false`
  result is expected and silent. The entry is fire-and-forget,
  allowlist-projected observability: it adds no state, retry, or user latency,
  never copies error messages, and contains no message, route, delivery-key,
  credential, or provider body values. Transport ambiguity, timeouts, rate
  limits, and server failures remain failed delivery attempts and must not
  start a second send.
- Every ordinary runtime web-control caller selects a branded descriptor from
  the policy-owned route registry. If runtime validation still finds a
  descriptor/policy mismatch, it writes one bounded warning through the
  existing durable runtime-log port before any request reaches the rejected
  target. The entry contains only its dedicated error code, HTTP method,
  policy-derived operation, rejection reason, and transport mode; it omits
  route, query, payload, description, member, response, and credential
  material. The log port uses the unadorned allowlisted transport so reporting
  cannot recurse. A log-write failure is best-effort and never replaces or
  suppresses the original typed policy error. This observability adds no queue,
  persisted state, retry owner, or fallback egress path.
- Newly authored ordinary assistant responses attach at most eight images,
  below Linq's 40-public-media provider ceiling. This keeps full-motion
  exercise sequences bounded without adding a second message or partial-send
  lifecycle; Murph teaches fewer movements when the complete useful sequences
  would exceed the budget. Linq text is rendered and checked against the
  provider's 10,000-character limit before private media is loaded or uploaded
  and before message-provider entry. A terminal direct-chat
  image failure stays image work and cannot recover as text alone. Hosted
  outbox logs retain metadata-only payload aggregates plus allowlisted request
  shape, provider correlation tokens, and response-body signatures, never
  member text, alternative text, URLs, routes, or provider prose.
- Non-affirmative Linq group reactions retain their consumed-at-ingress durable
  mailbox semantics, deterministic dedupe identity, and post-commit runtime
  signal. Before `BEGIN`, the reaction owner reads one exact canonical route,
  verifies active container access, and unwraps that container's exact active
  ingress root in the request-scoped cache. The transaction then locks Linq chat
  ownership, the route row, and ingress-root authority; it rechecks the exact
  route candidate, access, and `rootKeyId` before calling the generic mailbox
  append. A route or root race may trigger one fresh prepare-before-transaction
  attempt. Preparation/provider/KMS failure starts zero transactions, and the
  in-transaction mailbox unwrap must be a scoped-cache hit that cannot perform
  provider or KMS work.
- Domain-root candidate preparation reads one active-envelope metadata snapshot
  for the requested domains (at most four). The existing crypto owner privately
  associates it with the prepared candidates, so control/ingress preparation
  needs one metadata query rather than discovery plus two envelope reads.
  Snapshot envelopes still pass ordinary binding and signature verification;
  request-scoped unwrap reuse and zeroization remain unchanged. The snapshot
  grants no transaction authority: root locks and live active-root revalidation
  remain mandatory, and rotation or candidate races retain fresh preparation.
- Starter enrollment prepares every missing domain-root candidate and prewarms
  the exact control and ingress roots before `BEGIN`, keeping the same
  request-scoped unwrap cache through activation. The enrollment transaction
  retains its existing beneficiary lock, then locks control and ingress root
  authority and rechecks that an existing root still has the exact prewarmed
  `rootKeyId` or that a prepared candidate is still absent. A root transition
  or missing candidate may trigger one fresh prepare-before-transaction
  attempt. Both prewarm operations settle before transaction entry; signing,
  provider, or KMS failure starts no transaction, and activation's control and
  ingress unwraps must be scoped-cache hits.
- Invited Web launch consent removes the ordinary response-to-next-effect gap:
  once the committed consent status shows both launch scopes current, that same
  authenticated request asks the canonical idempotent Starter boundary to
  continue before acknowledging consent. Consent and enrollment intentionally
  do not share one long transaction. Messaging setup, recoverable direct
  billing, and every Family recovery state return a successful deferred result
  so the browser refreshes into their existing server-rendered owner; the
  direct-billing decision uses the same canonical recovery predicate as join
  rendering, and the Family decision is re-read under the same
  member/beneficiary lock that guards a Starter grant. A real Starter result is
  returned only after the grant and activation are durable, then the browser
  performs the established full-page Home or armed group-start handoff.
  Unexpected or transient enrollment errors still fail the request and replay
  converges on the same semantic grant. The client enrollment island remains a
  fallback for members who entered the page with consent already current.
- Mailbox producers use envelope append entrypoints. Prepared-root callers unwrap
  the exact active ingress root before `BEGIN`; the transaction locks and
  re-reads that root identity, then seals only from the matching request-scoped
  cache entry. A root change rolls back and permits one fresh full preparation
  attempt. The crypto-only token does not replace envelope target or workspace
  checks. Legacy envelope transaction adapters remain provider-capable and
  must not be mistaken for the prepared surface.
- Both mailbox append implementations allocate causal and lane sequences in one
  store-owned SQL statement. Data dependencies enforce the causal advisory lock,
  then causal counter upsert, then lane counter upsert; neither counter is
  touched before the lock. The standalone causal lock remains shared with
  freshness readers. The sealed item INSERT stays separate because sequence-bound
  payloads include `laneSeq` in their AAD.
- Mailbox envelope admission checks workspace existence with one narrow read
  inside its existing transaction and issues one insert-or-ignore only when
  missing. The warm read neither changes checkpoint fields/timestamps nor waits
  for checkpoint writes. Concurrent cold creation converges on one row and
  rolls back with a failed append. Target checks, crypto authority, dedupe locks,
  and sequence allocation retain their existing owners and ordering.
- Google KMS provider responses after a retry or taking at least 250 ms emit
  the existing allowlisted attempt timings, including SDK initialization,
  authentication refresh, and the KMS RPC. This records response receipt before
  integrity validation, never plaintext, credentials, resource names, or AAD.
  Fast first responses stay quiet; request deadlines and retry policy do not change.
- Privy completion settles live provider authority, the exact control-domain
  root, and existing private projections before `BEGIN`. It drains sibling
  preparation after a failure and reports the first observed failure. Identity
  and verified-email writes revalidate the exact root in the transaction and
  seal locally; exact root drift rolls back and permits one fresh full
  preparation attempt. The token is crypto identity only and is not member,
  invite, routing, or email authority. Cross-member phone conflict suppression
  reads only the blind-index owner id, so it neither decrypts the other
  member's private identity nor needs that member's root in the transaction.
- Settings linked-account removal treats the provider unlink as the first
  irreversible step. The browser retries only the bounded live-provider lag
  check; once Privy confirms absence, Murph's member-locked projection cleanup
  is idempotent and an interrupted attempt can resume without unlinking again.
  The same transaction appends the existing channel-update mailbox item when
  state changed. Its post-commit runtime signal is best-effort because durable
  runtime reconciliation remains the recovery owner. A refreshed Settings page
  derives provider absence against the still-canonical identity from existing
  state and exposes the same idempotent cleanup action without repeating the unlink. No
  retry job, timer, or additional persisted state owns this recovery.
- Connected-app email sends have no durable provider idempotency key or send ledger. Admit them only from current accepted user input in a private direct turn; scheduled, group, maintenance, system-notification, and output-only turns fail before provider egress. After an ambiguous dispatch, never replay the send. Reconcile only against a narrow recent Sent-mail window matching the primary recipient, subject, and substantive body, and leave the outcome unknown when that evidence is not decisive.
- Update architecture and verification docs in the same change that introduces new runtime entrypoints.
- Avoid hidden coupling between scripts, docs, and runtime code; document new dependencies in `ARCHITECTURE.md` and `agent-docs/references/testing-ci-map.md`.
- Codex App Server owns managed OpenAI standalone web search. Its exact
  `POST /v1/alpha/search` request uses native container authority
  and the Worker egress owner; a provider rejection remains the current tool
  failure and must not create a Murph-side retry, fallback search provider,
  queue, or durable search state. Unsupported methods, paths, providers, and
  invalid runtime identity fail closed before Worker-owned credential
  injection.
- Health-data withdrawal commits its revocation boundary, then waits for the
  existing per-user Cloudflare execution owner to serialize with earlier
  ensures, re-read the Web-owned grant, clear the write fence, and stop the
  runner before acknowledging success. Later ensures re-read consent under the
  same lock. The existing external retention tick redrives an interrupted stop
  through the same reconciliation for explicitly revoked members with a non-idle
  owner or retained target, without normal processing eligibility. Every member
  renewal surface waits behind the earlier stop before committing its new grant;
  hosted Web renewal then signals the existing Temporal workflow. Best-effort
  provider cleanup failures are secret-safe and do not roll back the grant. The
  external retention tick redrives remaining clinical, device and meal-photo
  cleanup after revocation is an hour old; device residue is eligible an hour
  after its last update. Repeating withdrawal also retries cleanup idempotently.
  Webhooks finalize an already-claimed trace without appending dirty work;
  scheduled selection and wake admission both exclude explicit revocation; and
  queued model work rechecks authority before usage is consumed. Renewal is a
  new durable grant, not an implicit cleanup rollback.
- Hosted core assistant inference uses the existing OpenAI Responses transport.
  Web prices new usage from the supported OpenAI model rate table and stores an
  immutable pricing snapshot. Previously settled usage is not repriced.
- Member usage diagnostics read one authenticated member and at most 31 days
  from `hosted_ai_usage`, returning bounded model/source groups and expensive
  turns. Recorded allowance costs remain authoritative; unpriced rows and absent
  tool profiles are visible coverage gaps. Tool volume uses the latest sanitized
  profile per returned turn and is measured in bytes, never invented token cost.
  The weekly optimizer makes bounded version-checked model-only edits and one
  member/occurrence-idempotent anonymous report; failed feedback cannot prevent
  cron completion. Only host-authorized, successfully committed weekly audit
  candidates can schedule feedback without member delivery. They keep the
  existing post-checkpoint hook active with no delivery or cleanup work; ordinary
  feedback still requires a sent current-turn delivery. Cancellation or failure
  before checkpoint prevents the audit callback.
  Web callback consumers deploy before runtime producers;
  absent ports or older callback routes return unavailable without retries or
  an alternate ledger owner.
- The operator `/ops/usage` collection is bounded independently of lifetime
  member count. The ordinary list reads at most 26 hosted-member primary keys
  to admit a 25-row page. Search instead reads one ID-ordered cap-plus-one
  candidate set and hydrates at most 100 matches: hosted IDs stay in the member
  owner, verified email uses only existing blind-index read candidates, and the
  final-four phone query uses the persisted masked hint. Search has no cursor
  pages and surfaces the 101st row only as overflow evidence. The suffix
  predicate has no dedicated index and may inspect the identity table, so it is
  an operator-only lookup and must not become a hot-path or background scan.
  Any capped or multi-member email/phone candidate set is discovery-only and
  keeps mutations locked until exact hosted-ID lookup resolves the target.
  Both modes use one scalar unfiltered whole-population aggregate, scope mailbox
  and immutable-usage groupings to admitted IDs, and run the canonical allowance
  gate sequentially in one short repeatable-read transaction per displayed
  member. No transaction spans members, no off-page member reaches the gate,
  and peak added transactional connection ownership is one.
  Starting any URL-backed search closes an open row confirmation and locks all
  row mutation entrypoints until the new server render replaces the old result
  set, so a stale row cannot be reset during navigation.
- One authenticated same-origin reset-everyone request reads at most 11
  ascending hosted-member IDs, admits 10, and invokes the existing canonical
  per-member serializable reset sequentially. Its existing locked member read
  also aggregates remaining Starter credit over the existing capped active
  grants; only the deficit to the standard Starter allowance is granted, so
  partial usage resets without duplicating other credits. This aggregate adds
  no database round trip; grants use the existing canonical mutation, with no
  external work in the transaction. It performs at most one stale re-read for
  that member, stops before acknowledging a remaining failure, and
  calls the bounded runtime recheck only after the member transaction commits.
  All runtime rechecks in that request share one five-second deadline; after it
  expires, later latency hints become pending without another provider call,
  while the remaining canonical member transactions continue sequentially.
  The browser issues at most one batch request at a time, offers a pause that
  takes effect only after the current acknowledged batch, and carries the last
  acknowledged ID plus one operation UUID created at destructive confirmation;
  there is no population snapshot, concurrent interactive transaction fanout,
  queue, scheduler, or persisted campaign. A known failure resumes strictly
  after the acknowledged cursor, while an ambiguous population response may
  rewalk from the beginning with the same UUID. Hiding a paused dialog keeps
  that UUID and cursor and keeps conflicting mutations locked. One validated,
  operator-bound same-tab `sessionStorage` locator also restores the UUID, the
  unfiltered starting population count, last acknowledged cursor, counts, and
  recovery phase after a component remount,
  same-tab navigation, reload, or browser-provided restoration of that tab
  session. An operator identity mismatch discards it; it does not provide
  cross-tab, new-tab, or closed-session recovery. The client must synchronously
  persist that locator before the first or any next mutation request; storage
  failure pauses without issuing the request. Explicit warned abandonment
  removes the locator before another UUID can start. This browser record is not
  a campaign or replay authority; the immutable member receipt below remains
  the sole effect owner. After population completion,
  committed wake recovery instead pages at most 11 existing wake-required
  receipts for that UUID, admits 10, and invokes only sequential bounded runtime
  rechecks under one five-second request deadline. It never reads current
  hosted-member rows or enters the reset transaction, so a member created after
  confirmation cannot join the old operation. That receipt-only phase may be
  hidden without locking ordinary search or row recovery, stays hidden across
  remounts and search navigation until the operator explicitly resumes it,
  reopens under the same UUID, or clears only after a transient warned
  abandonment; the abandonment presentation is not persisted.
  Each population member first reads the append-only
  `(operation_id, member_id)` reset receipt;
  the initial serializable member transaction writes that receipt atomically
  with any reset or grant, and one bounded conflict retry covers a concurrent
  request that races the same receipt. Receipt replay returns the frozen reset,
  unchanged, or skipped outcome without mutating current usage, while a frozen
  wake requirement may repeat only the bounded post-commit runtime recheck.
  A non-retryable `HOSTED_RUNTIME_USER_INACTIVE` result terminally settles that
  wake because no runtime remains applicable; retryable inactive results,
  transport failures, and orchestration timeouts remain pending.
  The locked transaction is the only outcome authority: it reads the live gate
  and exact period after the member lock. A valid included allowance with no
  materialized zero-usage period commits a skipped receipt and advances; if
  accounting materializes the period first, the reset observes that row, while
  accounting after a committed skip remains later usage protected by replay.
  The receipt is the only replay authority. Starter grants also retain the UUID
  in their existing immutable semantic key solely for append-time uniqueness.
  Thus a lost response cannot re-clear later included usage or append another
  grant after consumption. Receipt lookup is one compound-primary-key read per
  admitted member and initial mutation adds one insert; fixed sequential
  cardinality and peak connection ownership remain unchanged. Receipts contain
  no decrypted contact fact and cascade with member deletion.
- An authenticated Settings provider change commits Postgres first and then
  sends the payload-free `runtime_wake_requested` Temporal signal. The per-user
  workflow coalesces duplicate wakes as one boolean and calls the existing
  Cloudflare processing adapter even when Web facts are otherwise idle. A warm
  invocation compares its provider snapshot with the live preference,
  stops servicing further wakes on mismatch, checkpoints, and returns the
  existing immediate-recheck edge. This prevents repeated orchestration wakes
  from starving the handoff checkpoint. Blocked facts discard the wake;
  accepted processing clears it only when no newer wake arrived. Signal failure
  preserves the durable save, and the next invocation plus provider-entry gate
  remain the fail-closed backstop. The existing `runtime_recheck_requested`
  signal remains facts-only. This adds no mailbox item, direct wake, provider
  fallback, queue, or second preference owner.
- Wearable recovery-notice materialization serializes on its existing source
  row before revalidating eligibility and rereading the episode's mailbox key.
  A pending item keeps its original immutable payload and is re-signaled after
  commit; retries never rebuild it with a later timestamp, copy, or route.
  Consumed items remain terminal. Crypto preparation stays outside the bounded
  database-only transaction, and strict mailbox payload-conflict checks remain
  unchanged. Each serial candidate adds one exact source-row lock and at most
  one unique mailbox read, with no new external calls or pooled concurrency.
- Exact Cloudflare runtime completion makes the existing bounded owner-release
  callback, including when a mailbox retry remains in the future. Web sends
  `runtime_owner_released` after every successful final release, for either value
  of the immediate-recheck bit, regardless of actionable work. Early completion,
  duplicates and stale commands send nothing. Its opaque runtime-attempt pointer
  may clear the accepted-processing horizon only for that same owner; stale
  callbacks cannot release a newer owner. The signal creates no work and normal reconciliation
  facts still choose the processing mode. Callback or signal failure retains
  the existing durable owner horizon.
- A completed hosted runtime does not depend on the originating
  `RunnerContainer` activation surviving long enough to deliver its result.
  After a successful invocation, the container entrypoint clears its local wake
  and abort pointers and cleans request transport, then awaits the completion
  callback before decrementing the active-job count. Admission subtracts settling
  callbacks from that count, so a settling callback keeps the process alive
  without blocking a successor; running work still blocks admission. The bound
  completion route checks the attempt and generation against the Web owner and
  routes the result to its exact `RunnerContainer`. The container validates and
  completes its native invocation receipt, sends Web the early `complete`
  command, and records lifecycle cleanup acknowledgment only if Web accepts it.
  Web owns the final-release compare-and-swap. The ordinary settled outer result
  supplies the target for warm release; early completion alone retains ownership.
  Duplicate or stale receipts are harmless. The one-second best-effort callback
  reports `recorded` or `not_recorded` in diagnostics, never changes the completed
  result, and adds no completion poller or recovery queue.
- Hosted background admission uses one capability-scoped projection on the
  existing workspace checkpoint row. A capable runtime checkpoints an absolute
  `systemMailboxProgressGeneration` plus the independently calculated next
  default-processing wake; the generation stays equal or advances by exactly
  one only after explicitly proven durable system progress. Legacy checkpoints
  clear the projection atomically so an older runtime disables the gate instead
  of preserving stale authority. Orchestration may delay repeated system-only
  processing for 30 seconds, two minutes, then ten minutes while the progress
  generation and handled-through frontier remain unchanged. Workspace-version,
  attempt, signal, and selected-wake churn are not progress. A Junction resource
  scan that advances the start of the same finite window also proves progress,
  including empty dates. The provider reports that strict suffix; the device
  service credits it only after the owned continuation commits, and the runtime
  publishes it through the existing checkpoint generation. Unchanged cursors,
  new work, failed commits, and mere retry rescheduling do not qualify.
  Local system timers use the same execution-class predicate as imported work;
  a missing Web lane sequence changes handled-prefix accounting, never wake
  ownership. Known device reconciliation wakes cannot acquire default-owner
  bypass authority from the independent default-wake projection. The private
  Temporal consumer versions that defensive admission correction for replay.
  Due foreground, default-processing, provider-owned, and retention work bypasses
  the delay
  without clearing it. When live runtime evaluation disproves an overdue
  default-processing projection and selects a due model-free frontier, the
  runtime checkpoints the corrected projections before releasing that pass.
  This projection-only checkpoint re-reads every default-work source, preserves
  handled-through and the progress generation, and therefore cannot hide
  genuinely due default work or claim system progress. A no-progress phase that
  requests only this correction preserves an active checkpoint quiet window and
  does not start another quiet window after the preceding checkpoint has
  completed. Newly accepted foreground-priority input still restarts the
  ordinary floor. Generic progress is not evidence of a new user admission:
  cleanup-only passes and empty internal probes preserve an active window and
  do not create another full window after a checkpoint. Required provider
  cleanup and its follow-up save retain their existing ordering and replay
  barriers. Waiting for an active diagnostic/image job uses its work wait,
  without resetting either the checkpoint window or conversation warmth.
  This reuses the workspace CAS and Temporal timer owners; it adds no queue,
  scheduler, per-member state table, or second wake authority.
- A hosted-group projection grant that needs its first private projection and
  one generation-stable `runtime.maintenance-requested` control row commit in
  the same Web transaction. An append failure therefore rolls back the grant
  instead of admitting unrecoverable work. After commit, Web signals that exact
  mailbox pointer in parallel with bounded join-confirmation recovery, and the
  scheduled mailbox-handoff sweep includes an unimported row when the immediate
  signal fails or the process stops. Either best-effort signal can stall without
  starving the other. The durable null snapshot remains an explicit `pending`
  shared-read state until the member runtime materializes it. The shared handoff
  sweep also recovers group Journal facts, channel updates, destination-specific
  welcomes, group-join confirmations and group-sharing confirmations from the
  last 24 hours. It excludes explicit health-data withdrawal before its limit.
- Direct hosted Codex process projection includes the selected core provider
  and that provider's SDK credential placeholder. Changing providers
  therefore changes the warm-process launch identity; the replacement process
  cannot inherit the prior provider's endpoint or credential.
- Explicit remote verification is fail-closed. The dispatcher never retries on
  another executor or runs local and remote copies together; an operator may
  retry the same head only after recording a concrete infrastructure failure.
  Each admitted run uses one logged immutable Git candidate, so later checkout
  writes cannot change the work in flight. Static SSH gives every invocation a
  unique remote directory. Missing, malformed, or unresolvable local host, user,
  or port routing fails before remote execution; no other executor is selected.
  After the worker lock is acquired, native `tar` plus the production-compatible
  `zstd` stdin round trip must pass before Git reconstruction, installation, or
  candidate verification. The entrypoint internally selects `profile=static-ssh`;
  that profile ignores caller scheduling overrides and admits composed
  acceptance only when the worker reports both at least 10 logical CPUs and
  24 GiB of physical memory. The bounded capable plan retains the CLI release
  interlock and aggregated failure propagation; smaller or memory-unobservable
  workers retain the serial fallback. Its readiness line, plus the `resources`
  line for `verify:acceptance`, are required execution evidence rather than
  optional diagnostics.
  Crabbox's nested static lease and repository directories still resolve to one
  native macOS `lockf` descriptor above the run root, which remains the
  worker-capacity authority. A busy worker fails closed. The remote verifier
  inherits that descriptor, retains it while reaping its exact child process
  groups after `SIGHUP` or transport loss, and holds a native `caffeinate`
  idle-sleep assertion for the same finite lifetime. It then validates and
  removes only its exact outer run directory. The local artifact lock protects
  cooperating local producers and candidate capture; it does not claim remote
  completion. Availability before admission and shutdown stay outside Murph
  rather than introducing a daemon or lease-recovery owner.
- Use the concrete runtime contracts first: hosted runner wake/checkpoint behavior lives in `agent-docs/references/hosted-runtime-protocol.md` plus `apps/cloudflare/README.md`; deploy recovery and smoke expectations live in `apps/cloudflare/DEPLOY.md`; local device-sync and assistant daemon retry/control-plane behavior live in their package READMEs and tests.

- Web recovery sweeps share one absolute 22-second deadline, set before callback
  authentication. Old mailbox handoffs run first, then deferred device wakes,
  then due-device wakes; clinical admission runs alongside those stages. The
  handoff age gate keeps new producer work out of recovery. Due-device batches
  default to 100 items and handoffs to 25, both capped at 250; deferred batches
  default to 100. Each batch runs at most five operations concurrently. Stable
  per-user offsets spread eligibility over zero to five seconds from each batch's
  start; slow work can still bunch eligible items. Pacing holds no database
  connection and adds no per-item delay
  once an offset has passed. Handoffs also retain their five-second work cap plus
  the jitter window. Optional probes stop six seconds before the shared deadline
  so skipped or cancelled probes can still receive ordinary wakes. At the
  deadline, batches stop taking items and cancel and join their started calls.
  Temporal cancellation reaches only the first gRPC attempt, so the deadline is
  also set on the client's call context; a retry can outlive it by one backoff,
  about six seconds at most.
  Transactions use a one-second member lock bound and three-second duration bound.
  Acquisition stays on the pool's five-second checkout limit, with no recovery
  `maxWait` override. Ordinary database operations are awaited.
  A budget stop returns normal counts; unstarted rows remain due, and device
  backlog reporting includes both overflow and unstarted candidates. Transient
  clinical admission failures and started cancellations retry after 14 minutes;
  conclusive ineligibility waits a day. Clinical selection and admission failures are logged independently of the device response. Successful admission owns its date.
  Existing due state and mailbox ownership remain the recovery authority.

## Runtime Expectations

- Cloudflare ready inventory is a bounded allocation optimization within the
  unified runner fleet. `off` is the source default; `shadow` maintains the
  configured current-release global inventory, and `allocate` offers it only
  to authenticated foreground conversation work. The ready target defaults to
  two and is bounded to 0–32. Background-only work never claims inventory;
  member-owned warm reuse and fresh cold allocation share the normal lifecycle.
  Claims atomically remove one pristine slot. Refill counts only ready and
  provisioning slots, runs with bounded parallelism, and does not serialize
  new capacity behind abandoned-handoff cleanup. Durable recovery is scheduled
  before asynchronous preparation; coalesced maintenance and staggered reproof
  avoid withdrawing the entire ready inventory together. Cleanup batches are
  indexed and bounded, with deadlines and retry fairness. Late preparation
  cannot republish a slot after its coordinator has drained or retired it.
  `UserRunner` reserves the exact target before binding. Pending targets reconcile
  before new allocation, so ambiguous bind or stop results never open a second
  execution owner. Reuse requires exact identity and native warmth in one bounded
  container RPC; a bound row alone is insufficient. The one-way lifecycle moves
  from unbound to bound to retiring to retired, with no cross-member recycling.
  Foreign or contradictory identity and unsettled retirement retain the exact
  stop target for retry. Legacy references keep their original namespace until
  safely retired. Mode `off` drains only coordinator-owned inventory and does
  not interrupt bound member work. Allocation outcome, reason, and duration remain
  metadata in the existing latency phase breakdown and immediate Worker log.
- Initial onboarding has one Postgres completion owner across website and
  native clients. Existing members are backfilled complete. During the
  migration-first rolling deploy, a temporary database default also completes
  inserts from the still-serving legacy writer; the current member creator
  explicitly writes null for genuine new-flow members. Retire that default in
  a later migration only after the legacy writer has drained. New-member save
  or skip locks the member row and records preferences plus completion in one
  transaction; the first completion wins and later attempts return an
  idempotent completed projection without preference mutation. A failed write
  leaves the picker mounted with its unsaved choices, while an unavailable
  best-effort runtime wake does not roll back durable completion. Native
  foreground refresh and every authenticated Home load re-read the canonical
  fact; query markers and Web-session history do not gate the flow. A
  user-initiated device or connected-app completion result takes foreground
  priority on Home, and closing it refreshes plain Home before pending
  onboarding renders. Optional Web and native contact projection fails soft to
  no contact-card step while the catalog and Health continuation remain
  available. No local flag, lease, cleanup worker, or second reconciliation
  owner exists.

- `packages/assistant-engine` owns one resident Codex App Server process and one
  memoized readiness promise on that process. Readiness covers spawn plus the
  App Server initialization handshake; it does not reserve the process for a
  turn. Its warmth is scoped to one restored workspace: the Cloudflare
  container invocation boundary synchronously stops the exact engine-owned
  process before it starts any hosted restore path that validates, replaces,
  clears, or sanitizes Codex home, so the replacement rebuilds private indexes
  against the restored home. Matching preparation callers join that same
  promise, while a matching
  foreground turn synchronously reserves the exact process before joining its
  readiness. Hosted preparation is a one-shot decision from the first fresh
  auto-reply-enabled pre-pass conversation candidate: Linq or Telegram may admit
  it; email, self-authored Linq, bootstrap, system, maintenance, replay, and
  active-turn imports may not. The existing engine-owned slot-transition lock
  serializes inspect, exact teardown, publication or reservation, and
  workspace-boundary admission; it is not held while initialization readiness
  runs. The admitting caller receives a cancellation handle bound to that exact
  process, so a stale caller cannot cancel a later replacement. There is no
  second lock or readiness owner.
- Every App Server stop path rejects all pending JSON-RPC requests promptly and
  tears down the exact process object. Speculative preparation never replaces a
  healthy claimable resident with another launch identity; only authoritative
  foreground acquisition may do that. Preparation failure, timeout, abort, or
  unhealthy-process replacement must finish exact teardown before a fresh
  process is published. Late completion from the old object cannot mutate the
  resident slot, and a foreground turn falls back to ordinary fresh startup
  only after failed preparation is fully cleared; preparation failure never
  consumes or silences accepted work.
- Before snapshot construction, the checkpoint owner first closes and joins
  asynchronous preparation admission, then cancels and awaits exact teardown of
  readiness that is still pending and unreserved. Invocation release performs
  the same join. A ready idle process remains on the existing warm-process path;
  a reserved or running process remains on the existing turn-quiescence path.
  The slot owner marks the full boundary call active: resident preparation
  declines and warm
  foreground or account acquisition begun while it is active fails busy rather
  than queueing new publication behind it. A caller that already obtained a
  slot-transition ticket retains FIFO priority, so the boundary observes that
  process or fails busy rather than overtaking it. The boundary holds the
  slot-transition lock only through the exact-process decision and any
  pending-preinitialization teardown or ready-process reservation. The
  potentially long background-work wait then runs outside the lock under that
  reservation. Hosted conversation warmth ends ten minutes after the latest
  genuinely accepted inbound user's original server receipt. Process-only
  initialization, generic requests, housekeeping, and invocation completion do
  not extend it. The native Containers SDK schedule is independent of generic
  activity renewal. Expiry never authorizes interruption of active accepted
  work: existing lifecycle/ownership fences and health checks protect it until
  safe completion or durable recovery. A failed or uncertain stop retains a
  pre-armed recovery check, not new warmth. Drained expired and background-only
  children stop without another grace period; future durable wakes can start
  cold. DO reactivation preserves the SDK task, while process replacement does
  not inherit a completed process's watermark.
  Activity expiry rearms and yields to an active invocation before acquiring the
  lifecycle lock, which the invocation retains until its response settles. An
  exact completed receipt instead starts abort-and-stop recovery for a retained
  transport-uncertain invocation whose response was lost.
  Maintenance must not hold the SDK alarm open behind that long-running work.
  Destructive cleanup remains locked and rechecks interaction ownership after
  external reads; scheduling a future check grants no new conversation warmth.
- The production database-health operator alert is an independent Cloudflare
  singleton so the monitored Postgres database cannot take down its own page
  owner. A five-minute Cron Trigger records one normalized PlanetScale sample
  or classified failure in Durable Object SQLite and prunes history after 30
  days. A two-minute persisted run lease coalesces overlapping cron delivery.
  After lease admission, a scheduled timestamp at or before the newest persisted
  sample resumes only pending delivery from that latest observation. It does not
  scrape, overwrite evidence, advance counters, or readmit old conditions. This
  keeps failure counts aligned with distinct samples across completed-slot replay
  and restart; pending delivery still observes its body/key and hourly fence.
  Before six failures, inherited counters are capped by the contiguous failed
  suffix of the newest five distinct samples, stopping at the latest healthy
  sample. This repairs old-writer replay drift without counting failures from
  an earlier recovered gap. Counts already at or above six remain unchanged to
  preserve one-shot outage state. The reconciled count commits with the next
  collected sample and alert admission in the existing SQLite transaction.
  Concrete unhealthy gauges page immediately. Metric families are normalized
  independently: primary-only Postgres and PgBouncer families require an
  explicit `planetscale_role="primary"` label, while the edge connection-error
  family remains role-less by provider contract. An absent or structurally
  unusable family remains unknown,
  its canonical allowlisted name is retained with the failed sample and warning,
  and every available signal is still evaluated. No unknown value becomes zero.
  A collection that fails before producing a usable observation, including a
  scrape with every required family absent, receives one bounded retry after one
  second, outside any storage transaction. Only an exhausted two-attempt
  collection increments the consecutive-failure state. A usable partial
  observation remains single-pass when any available signal is unsafe, so
  concrete evidence is evaluated without delay. Otherwise it receives exactly
  one confirmation after one second. A complete confirmation replaces the
  partial observation, an unsafe confirmation is returned immediately, and an
  incomplete or failed confirmation retains the original omission. The
  connection-error family tracks direct port 5432 and pooled application port
  6432, keyed by port and region so their counters cannot collide. Any observed
  supported port makes the family available. An absent port is diagnostic sparse
  label cardinality, not a collection failure. An observed port can still
  produce a positive non-replayable condition. Parsed counter observations are
  evaluated in scrape order against a run-local baseline before persistence. A
  new or reset series from the first partial is initialized before confirmation,
  an increment between scrapes remains alerting evidence, and a series omitted
  by the selected final snapshot remains in the next baseline. PlanetScale's
  documented example
  30-second Prometheus scrape configuration is not a freshness guarantee, so it
  does not justify a longer delay or another provider call. Every available
  confirmation signal is evaluated. When the original observation is missing
  only the whole connection-error family, a safe incomplete confirmation may
  compose recovered supported-port counters with the original complete gauge
  evidence. A port first observed by confirmation advances its baseline. Each
  observed port replaces and advances only its own usable series baseline, an
  omitted port retains its prior baseline, and new or reset region series are
  independently suppressed. This makes transient counter-family absence less
  noisy without converting unknown to zero, replaying an old delta, or weakening
  the six-check telemetry fallback. The confirmation retains the existing
  two-observation/four-request ceiling. Including two sequential ten-second
  fetch timeouts per observation, its 41-second worst-case wall time remains
  below the persisted two-minute run lease and the platform's 15-minute
  scheduled runtime. Structured failure warnings include the actual
  parsed-observation count and per-port omission counts, without raw provider
  payloads or signed scrape values.
  Discovery, scrape, parse, or incomplete required metrics must recur on six
  consecutive runs before paging the monitoring condition. A failed check never
  erases a successfully parsed observation: even an all-family-
  missing parse remains an incomplete observation if its retry later fails,
  while `unavailable` means that the check produced no parsed observation.
  Crossing the threshold persists one bounded telemetry-page obligation in the
  existing incident row. The represented first six-check window counts
  incomplete versus unavailable observations, unions only canonical missing
  families, and sums parsed observations plus exact 5432/6432 omission counts
  from checks where the whole family was absent.
  It uses the threshold time as its window end. One bounded evidence value on
  each existing sample
  preserves that aggregate provenance across restart. Legacy evidence without
  port detail remains readable; any window containing it reports unavailable
  port detail rather than presenting the detailed portion as an exact ratio.
  Structured warnings can retain a sparse-port omission during another
  collection failure, but durable evidence clears that diagnostic count unless
  the canonical connection-error family is missing. This preserves the legacy
  reader correlation invariant across rollback. Legacy single-port monitoring
  obligations remain readable. While telemetry is incomplete, the obligation
  survives an occupied pending-message slot, restart, and connection-error-only
  prioritization. A complete check clears an obligation that has not entered a
  pending message, even when an older concrete-pressure message remains pending.
  Once a pending body includes telemetry, preserve that body and its idempotency
  key through recovery and restart: a recipient may already have received it.
  A later gap after unadmitted recovery starts its own six-check window. There
  is no backlog of recovered monitoring-only incidents. The additive
  columns retain the existing schema version so a rollback Worker can ignore
  them. Current code recognizes the prior Worker's cleared pending key/body with
  the telemetry marker still set as an acknowledgment and removes the stale
  obligation before re-admission.
  A newly opened incident or one-shot connection-error condition admits its
  exact body and idempotency key in the same synchronous SQLite transaction
  that persists the sample and advances the generalized connection-error
  counter baseline. Port 5432 retains direct migration-admission wording. Port
  6432 is a distinct pooled application connection-error condition; the metric
  has no reason label, so the page cannot claim a specific provider rejection
  reason. If another immutable page already owns the single pending-message
  slot, the same transaction advances the sample baseline and accumulates each
  later category's count plus latest check time in the existing alert row
  instead of dropping it. An acknowledged older page cannot close the incident
  while that evidence remains. The next run with a free slot atomically
  promotes the accumulated categories into one non-replayable page, retaining
  any owed telemetry condition in the same body, which then follows the
  ordinary attempt fence, health preflight, exact-body retry, and restart
  contract.
  When a connection error forces admission inside an acknowledged incident's
  closed attempt fence, that pending body contains only the non-replayable
  connection-error categories plus any durable telemetry obligation already
  available at admission; co-occurring replayable gauges remain in the
  persisted sample but cannot become stale pending claims. Pure deferred
  evidence keeps the latest stored check time among its included categories;
  when a current connection-error delta joins the promoted counts, the page
  uses the current check. Historical telemetry carries its separate observation
  time. That exact combined page owns the next eligible attempt and
  acknowledgment clears the represented telemetry obligation, avoiding a
  second notification lifecycle.
  A replayable condition still unsafe at that boundary remains eligible for the
  following paced recurrence. The same one-slot ordering applies in reverse: a
  later connection-error obligation waits behind an older page but cannot be
  consumed by the counter baseline. This explicit prioritization keeps admitted
  bodies immutable without another message queue or delivery lifecycle.
  An acknowledged incident's replayable gauge does not admit stale evidence
  while the attempt fence is closed; once the fence opens, a still-unsafe
  current gauge admits the recurrence. An unadmitted monitoring obligation does
  not occupy a closed provider fence. Until an incident admits its first page,
  concrete evidence, including either connection-error category, that appears
  on the threshold or a later sample persists in one combined immutable body
  with exact identity, concrete check time, and
  condition-local telemetry time; both facts share the first eligible attempt
  and one acknowledgment cycle. For an acknowledged-incident
  recurrence, the first eligible sample supplies any still-current concrete
  evidence and historical telemetry carries its own observation time. An
  acknowledged telemetry-only notification is one-shot while collection remains
  continuously incomplete or unavailable; its current samples remain queryable,
  but they do not admit repeated pages or add monitoring copy to concrete-pressure
  recurrences without a currently owed obligation. A complete healthy sample
  cannot discard an unacknowledged telemetry obligation or rearm a separately
  recovered gap.
  Once any owed page is acknowledged, complete collection closes that incident
  and rearms telemetry. An already pending page is
  processed or deferred before a later clean sample can close the incident,
  and only an acknowledged provider response clears it. Provider entry is
  globally fenced by the persisted last-attempt
  timestamp, so neither a new incident, recurrence, retry, nor worker restart
  can attempt Linq more often than once every hour. The attempt time is
  actual wall time, not the Cron slot, and is written before network egress.
  The message's UTC check time likewise comes from the actual completed
  collection run while the Cron slot remains only the persisted sample
  identity. Every eligible cycle independently retrieves both configured
  direct chats and current line reputation; unhealthy or indeterminate health
  suppresses that destination's message POST without blocking the other
  destination, and retains the pending alert for the next paced cycle. Healthy
  destinations are compared before provider entry. Primary recipient identity
  is required before any secondary POST: an unresolved primary identity
  suppresses both positions, while an unresolved secondary identity does not
  block a healthy primary. A known primary identity with unhealthy or
  indeterminate delivery health still permits a healthy distinct secondary
  POST; the suppressed primary keeps the page pending.
  Distinct chat ids that resolve to the same external recipient admit only the
  primary POST and keep the page pending; after configuration is corrected,
  stable provider
  idempotency deduplicates that primary replay while the actual secondary
  receives the page. Delivery otherwise posts into each configured chat, so
  the page leaves from the line preflight checked. Linq answers a key whose
  message it deleted or expired with 404 and never resends it, so a 404 earns
  one resend under a key bound to that chat; a chat Linq cannot find 404s
  again and the page stays pending. The secondary chat is optional and is
  currently retired by the deploy, so pages go to the primary only. The primary retains the persisted Linq
  idempotency key and the secondary uses a stable derived key. A
  transport-ambiguous or rejected send keeps the exact persisted body and both
  destination keys for the next eligible cycle; only acknowledged entry to both
  distinct recipients clears the pending alert. An idempotent replay of a
  destination that already succeeded cannot produce another recipient-visible
  message. Acknowledged concrete-condition recurrences advance the alert
  sequence and deterministically select from one hundred reviewed,
  observation-scoped openings by persisted incident and alert identity. An
  opening may say only that the recorded check met alert criteria; current-state
  or condition-specific claims must come from evidence that proves them. The
  recorded evidence and check time make each body specific, while a retry
  retains that truthful exact body after recovery. The bank size is an explicit
  bounded operator deliverability contract rather than a claim about platform
  filtering: at the hourly cap, one incident traverses one hundred reviewed
  leads before repeating one. Literal reviewed data avoids a prose generator,
  provider dependency, or second runtime copy owner.
  The physical SQLite sample columns deliberately retain their schema-v1
  `direct_connection_error_*` names for rollback compatibility. Current code
  stores the generalized two-port baseline and aggregate delta in those columns;
  pooled deferred evidence uses additive category-specific columns without a
  schema-version increment.
  Telemetry-only copy instead states that monitoring is incomplete or
  unavailable and cannot claim that the database itself is under pressure.
  Message variation must remain contextual and deterministic, never random
  padding, filler, invisible characters, or provider-generated prose. Database
  pages intentionally have no quiet hours.
- Linq edit delivery is at-least-once and remains owned by the existing hosted
  mailbox. A per-source advisory lock serializes correction planners from
  lineage read through correction append; ordinary accepted messages write the
  blind source index without taking that lock. An edit that races an
  uncommitted original sees the source as missing and returns the existing
  retryable response so a provider retry observes the committed original.
  Provider event identity makes exact replay idempotent, changed replay
  conflicts, stale edits cannot replace newer corrections, and equal
  timestamps fail closed as ambiguous. One original plus the provider-supported
  five corrections is the hard lineage bound. If an edit arrives before its
  original, Web returns a retryable response only during Linq's documented
  retry horizon and then terminates without inventing a local pending queue.
  Roll out the nullable source index first, deploy readers and ordinary-message
  writers next, wait through the maximum edit plus webhook retry window, and
  enable the `2026-02-03` edit subscription last.
- Linq instant start uses the existing planner twice around the starter-usage
  owner. The first transaction may create the canonical member, verified inbound
  phone identity, pending same-line route, and invite, but it neither counts the
  inbound nor appends the conversation. The invite records the persisted
  model-source admission event and is the single-owner token for that exact
  original inbound. Only the transaction whose unique phone-identity insert
  actually creates a genuinely new member may mint the token; if another inbound
  wins that identity during classifier latency, the admitted planner re-reads the
  winner under the shared participant-phone lock, cannot mint a token, and
  follows the ordinary signup-link path without attaching its event to the
  winner's invite. While a token remains pending, a different inbound for the
  inactive member exits retryably before accounting or side effects instead of
  continuing or canceling the start. The enrollment owner locks the existing
  usage-credit beneficiary, revalidates the exact invite and event, appends the
  policy-versioned $4.50 starter grant when absent, activates the member, and
  clears the token in the same transaction. No Stripe state or network call is
  created on this path. The grant source records `linq_instant_start`, so replay
  recovers provenance from the immutable ledger. A second ordinary planner pass
  observes active access, promotes the route, counts the original inbound once,
  and appends it once. Later inbounds then take the ordinary active-member path.
  Any classifier, configuration, route, conflicting billing history, or
  activation failure falls back to the existing signup-link path, while the
  single-owner wait remains provider-retryable, without creating a second
  entitlement, queue, or runtime.
  Before generation, Web claims the exact eligible chat/event only when the
  provider payload contains one non-empty text part. Source-part cardinality is
  preserved rather than deduplicated by type, so two text parts cannot enter
  the fast path after their text is joined. Web then runs one bounded
  tool-free Murph reply generation beside the admission classifier and enrollment. After the planner converges and before any fallback side
  effect, only an exact model-approved active direct wake retains that claim for
  Web delivery; every other successfully planned outcome marks the same row
  skipped. A caught planning failure also skips an attempted row before
  rethrowing because no reply body exists to resume; the skip writer leaves
  provider-started, failed-with-payload, and completed rows untouched. The
  exact-event settlement reads the existing row under the chat lock and is
  never gated by request-local generation state, so replay can finish a rolled
  back settlement without creating a synthetic skipped row. The
  active-member replan still owns route promotion, inbound accounting, and the
  canonical inbound mailbox append before any generated reply can be sent.
  Ordinary established direct Linq messages use the same authority-free shell
  hint as soon as pre-transaction routing preparation resolves the eligible
  active member, before mailbox-root KMS work and transaction entry. This hint may
  overlap or fail without changing the plan: it creates no fence or mailbox
  owner, and only the accepted Temporal signal permits the direct ensure.
  A definite route-read or route-projection failure after generation confirms
  that same attempted row was skipped before allowing ordinary-runtime
  fallback; if the skip cannot be confirmed, Web retains ownership and the
  activation wake stays suppressed. The bounded classifier prefix is eligible
  for a Web reply only when it represents the complete normalized source text;
  longer one-part text keeps its ordinary full-mailbox runtime path.
  A reply claim extends the existing `HostedLinqDelivery` row with the exact
  encrypted body in the same short database transaction that claims provider
  dispatch. Linq receives the stable event-derived idempotency key. An
  ambiguous or retryable send retains that ciphertext, suppresses both the
  conversation and deferred activation wakes, and replays only the same body;
  it never regenerates the reply. A skipped claim or definitive pre-acceptance
  rejection with no retained payload is terminal for this template and cannot
  be reopened by an exact webhook replay; the ordinary runtime remains the
  reply owner. Provider acceptance is the irreversible sender boundary even
  when it observes an already-buffered failed receipt: Web records the accepted
  outbound and never transfers the same inbound to the runtime. Exact replay
  and runtime dispatch derive ownership from one ordering: any provider
  correlation is answered; only a definitive uncorrelated pre-provider
  terminal row is fallback. Later receipts remain delivery evidence and cannot
  authorize another response. Other delivery templates retain their existing
  retry behavior.
  After provider acceptance,
  one short transaction records the delivery milestone, appends the ordinary
  self-authored Linq conversation envelope, stamps both that row and the exact
  inbound row consumed, and clears the encrypted delivery payload. The runtime
  is then signaled from the consumed outbound checkpoint, so mailbox replay
  imports both rows as context with null reply targets and the next member
  message continues through the normal runtime without a duplicate first
  response. A different inbound or direct-to-group transition waits behind an
  unresolved first-turn obligation, and the exact route, direct audience,
  active access, and unconsumed inbound are revalidated before send and
  finalization. Generation timeout, unavailable configuration, unsafe output,
  an incomplete bounded text representation, or an ineligible multipart
  message leaves the existing inbound runtime path unchanged. Immediately
  before runtime Linq provider dispatch, the existing egress route reopens the
  validated source event's exact instant-delivery row under its existing chat
  lock: unresolved ownership defers, accepted or delivered evidence ends the
  stale runtime reply, and terminal fallback or absence permits the ordinary
  runtime claim. The already-answered result terminally supersedes the stale
  runtime outbox intent: it is neither retried nor recorded as a failed send,
  and it schedules no failure-recovery input or wake. This adds no
  second queue, transcript store, workflow kind, or runtime state owner; all
  database work remains exact-event and single-row rather than collection
  fanout.
- Linq signup-link terminal failures recompute suppression under the existing
  member-row lock without reading delivery history into application memory.
  One scalar statement checks only the exact five source references for the
  failed generic or source-event-digest identity and whether any syntactically
  valid five-attempt identity remains live for that member/day. Both probes use
  the concurrent partial `source_ref text_pattern_ops` index restricted to live
  `invite_signup` and `invite_signup_fallback` rows. Receipt ordering remains
  the terminal authority: a same-identity live attempt suppresses reopen, a
  different group-aware identity may reopen only its group context while
  retaining daily suppression, and the daily marker is released only after no
  live identity remains. No cache, queue, or duplicate projection owns this
  state.
- Web and companion onboarding use the same semantic-keyed starter grant with
  their own bounded source references. A repeated enrollment cannot replace the
  accepted grant or add balance. Historical trial metadata remains for
  paid Stripe normalization and migration audit; missing legacy provenance maps to
  Unknown rather than being inferred from mutable identity state.

- Define startup requirements, health checks, and critical invariants.
- Document retry/idempotency expectations for writes or background work.
- Add tests for failure modes before relying on production-side recovery logic.
- Short-lived connected-app, sensitive-action, device-connect, device OAuth,
  Clinical Records connect, and Clinical Records OAuth rows never trigger a
  global expiry sweep from foreground creation or provider admission. Exact
  reads and consumes fail closed when the addressed row is expired. A
  member-bound device OAuth consumer reads only its owner hint before the
  transaction, locks that member before the exact state row, and revalidates
  the owner under both locks. Credential replacement and account deletion use
  the same member-before-state order; unowned device state and Clinical OAuth
  consumers require only their exact state lock. If retention wins an expired
  unconsumed device row before its callback obtains that lock, the callback
  fails missing without replay evidence or provider work. The hourly retention
  owner owns backlog deletion. Started
  connected-app, device-connect, and Clinical Records intents retain their
  exact completion row for one bounded 30-minute grace past link expiry.
  Consumed device OAuth claims remain with exact callback finalization and
  recovery; consumed Clinical OAuth claims remain while an incomplete linked
  connect intent exists. Clinical bearer claims stay
  non-redeemable after public expiry; a connected-app provider callback that
  already owns its started row may finalize until the shared owner cutoff.
  Connected-app retention, callback completion, and account deletion all derive
  that cutoff from one owning helper and one frozen operation time. Account
  deletion reads at most 21 deterministically ordered incomplete intents to
  admit a maximum of 20 provider-cleanup owners, fails closed before provider
  fan-out on overflow, and ignores an owner-dead physical row while hourly
  retention reclaims it. This covers provider setup and valid callback
  finalization without creating another worker or lease table. Retention
  deletes only owner-dead eligible expiry-indexed rows
  serially in expiry-and-primary-key order under the smaller control-artifact
  batch and max-batch ceilings, with `FOR UPDATE SKIP LOCKED`. The unbound
  sensitive-action lane has a partial expiry-and-token index so durable
  approval history cannot enlarge its transient claim scan. Approval-backed
  rows remain with their approval owner.
- Mailbox content retirement keeps ciphertext retirement, policy non-reply
  recording, and contiguous conversation-floor advancement in one bounded
  statement. For each member touched by the at-most-5,000-row retired set, the
  floor owner uses the existing member/lane/sequence index to read only the
  first unconsumed blocker above the current floor. It excludes exact rows
  retired by the same statement and never aggregates the member's remaining
  pending backlog.
- Account deletion must not discard its only external-cleanup owner. The
  canonical account transaction persists the KMS-encrypted, foreign-key-free
  receipt before deleting the member. The existing hourly retention sweep
  retries Cloudflare, isolated runtime-log deletion, Temporal workflow
  termination, Stripe-customer, and Privy-user targets independently;
  confirmed absence is idempotent success, completed targets are skipped, and
  unconfigured, timed-out, or ambiguous targets remain pending. Temporal is
  complete only after every captured runtime workflow is terminated or
  confirmed absent. Its receipt stores the first unconfirmed runtime index in
  the immutable encrypted identifier order, advances that cursor only through
  contiguous successful batches of four, and applies retry backoff only when
  the cursor does not move. Its predeploy expansion uses a nullable column with
  default zero for existing receipts and old-Web inserts; the exact-deployment
  postdrain contract lane fails on any null before requiring the column. The
  deletion request returns `cleanupPending` immediately after the canonical
  transaction instead of waiting on those targets. Each retention attempt has
  a bounded target deadline, and the bounded batch runs receipts concurrently so one
  stalled vendor does not block unrelated retention work. Because every
  provider delete is idempotent and progress is monotonic, concurrent attempts
  may duplicate a provider request but cannot erase completed progress or
  report convergence before the receipt itself is deleted.
- Every direct subscription Checkout attempt is an encrypted member-owned row;
  Family retains its single encrypted session in the existing billing attempt
  owner. A first-time direct subscription Checkout never pre-creates a
  standalone Customer: subscription-mode Checkout creates it only when the
  owned Session completes, and completion binds the Customer and Subscription
  together. Direct Checkout completion prepares its live provider snapshot,
  encrypted billing identifiers, and email before taking the member lock; the
  transaction only revalidates durable ownership, accepts the existing attempt,
  and writes the prepared values. Pulse Session metadata resolves only the
  member ID: after taking that lock, completion rereads the authoritative
  redemption, phase, status, and subscription lookup key before deciding
  whether an identity is replaceable. That decision read selects no encrypted
  fields and therefore cannot call KMS. A loser preserves the current identity
  and is canceled after commit; an unexpected policy rejection after acceptance
  aborts the transaction. Before browser or webhook completion takes the member
  lock, it durably provisions only control and ingress through their existing
  short transactions, unwraps both into the request-scoped cache, and prepares
  ephemeral device and runtime candidates. Complete root presence is also
  activation proof for group participant projection, phone-call authority, and
  activation recovery, so those final candidates become durable only inside the
  accepted winner transaction. The locked winner path selects only attempt,
  lookup-key, freshness, and entitlement scalars, writes the accepted scalar
  trial facts, and lets private-field batch projection reuse the concrete root
  keys already in the scoped cache; it does not project a rich billing snapshot
  or make a KMS request. Stripe event reconciliation likewise prepares its
  canonical provider snapshot before the lock and revalidates the database
  owner inside it. After Stripe creates a session, Checkout creation
  re-locks the owner and returns the URL only after binding that reference; if
  suspension or deletion won, it expires the session instead. Account deletion
  suspends first, re-reads all direct attempts and Family billing owners,
  expires every open session, absorbs an expiry/completion race by canceling
  the resulting subscription, and reuses the exact bound direct-PaymentIntent
  cancellation owner before preparing the final customer-cleanup receipt.
  Provider `processing` or `succeeded` state remains a deletion blocker; only a
  provider-proven cancellation may terminalize local `payment_pending` state.
  Direct paid and direct Trial conversion to Family updates the exact existing
  Subscription in place under the owner lock, clears Trial-only metadata, and
  ends a Trial immediately instead of creating a competing Subscription. A
  stale local owner or changed Stripe source fails before that update. If an
  older competing Checkout nevertheless pays after Family wins, the ordinary
  invoice reconciliation owner cancels it and attempts only the exact full
  one-invoice/one-payment refund; partial refunds, balance credit, credit notes,
  pagination, or multiple allocations remain support-required rather than
  guessed.
- Stripe short-database effect owners use an expand-first compatibility
  cutover. The expand release adds nullable scalar claim state and only reads
  it under the existing member-row authority locks; legacy direct, Family,
  sponsorship, and account-deletion writers reject a present opaque claim
  before provider work or relationship mutation. Linq and direct Telegram
  Family acceptance classify that exact retryable rejection into their existing
  visible-secondary reply owner; a failed reply keeps the webhook retryable.
  Account deletion keeps its confirmation dialog and typed phrase in place for
  the same exact rejection instead of reloading away the recovery action.
  Direct Checkout treats a claim-only owner group as Family billing authority,
  and direct Subscription admissions reject an exact owner-group conversion
  claim. Claim-only Family drafts are billing authority rather than removable
  setup, and account deletion locks every implicated Family owner before its
  beneficiary. Customer Portal admissions perform the same claim-aware owner
  check before and after session creation; the Family check reads only the
  owner group and its billing scalars while locked, then decrypts the one
  required Customer id after the database transaction. Generic Stripe webhook
  reconciliation distinguishes that transient claim from settled Family
  authority and leaves its existing accepted receipt failed and non-poisoning
  until the claim clears; the same receipt then replays normally. Before any
  later owner writes a claim, its claim-disabled phase must stop issuing
  mutation-capable Portal sessions, preserve cancellation through the
  replacement owner, and drain or provider-invalidate previously issued
  sessions. Once the first claim exists, the cutover is the rollback floor. The
  exact release and removal sequence
  lives in
  `agent-docs/operations/stripe-effect-compatibility-cutover.md`.
- A never-paid Family owner draft is recoverable without a repair queue or new
  status. Invite acceptance may treat only an exact inert owner-only group as
  removable, then claim the invite, write the destination membership, and
  delete that draft in one transaction so a later validation failure cannot
  strand or consume the invite. An authenticated manual abandonment first
  retrieves and, when needed, expires the exact bound Checkout outside the
  transaction. The owner lock then rechecks every draft relation, billing
  authority field, and Checkout claim. A completed or replacement Checkout,
  another member or invite, paid capacity, direct paid conversion, or any
  inconsistent billing shape wins and leaves the group intact. An unbound
  Checkout claim becomes removable only after the existing 24-hour stale-claim
  boundary. A delayed duplicate binder first retrieves the exact Session and
  preserves or applies any subscription already accepted by the group; it may
  expire an open Session, but may destructively close a completed Session only
  after the owner boundary proves the original group no longer exists. The
  explicit use-invite response is idempotent after cleanup commits, so response
  loss returns the already-validated invite without recreating billing state.
  Before cleanup, the recovery projection owns the exact group and nullable
  Checkout attempt. Both the explicit use-invite flow and the rendered manual
  abandonment action carry that pair into the route; every abandonment call
  requires it and rejects a changed group or attempt before provider cleanup or
  a transaction can affect the replacement. The proved browser action uses the
  versioned `/api/settings/billing/family/draft/claim` route while the legacy
  route also requires proof: a new browser on an old instance receives 404, and
  an old browser on a new instance receives 400, so mixed-version traffic fails
  safely during convergence.
- The Family owner snapshot admits at most the six supported active and pending
  seats before reading private invite history. Active membership admission uses
  the existing group/status index without a pre-limit sort; live pending invite
  admission seeks by group/status/expiry/id. Both restore created order only
  after the cap checks pass. The ordinary root-client read evaluates roster,
  paid capacities, and accepted-invite history in one short repeatable-read
  database snapshot, then closes that transaction before private invite
  projection and decryption; a caller already inside a canonical transaction
  reuses it instead of nesting another transaction. For each current non-owner
  member, one indexed lateral lookup selects only the earliest accepted invite;
  departed members and later historical accepts never reach decryption. A
  roster that exceeds the product invariant fails closed instead of turning a
  settings read into an unbounded history scan.
- Stripe receipts poison after the normal attempt cap when a failure remains
  permanent, regardless of whether the owning billing transaction already
  committed. Concrete Stripe/Prisma/network failures remain retryable, and a
  committed entitlement's required runtime recheck is wrapped as an explicit
  retryable obligation. Replay-safe cleanup or notification work does not gain
  blanket retry authority merely because it runs post-commit. No second queue
  owns redrive.
- A completed Stripe receipt persists the exact mailbox item identifiers for
  every `member.activated` result it committed. Runtime-wake replay reads only
  those identifiers and revalidates the mailbox kind; a malformed non-null
  projection fails closed. Receipts written before this additive field was
  deployed retain the legacy lookup solely as a mixed-deploy transition, while
  account deletion may legitimately cascade a pointed-to mailbox item without
  changing the completed billing outcome.
- Immediate paid-plan upgrades use a one-item Customer Portal
  `subscription_update_confirm` session rather than a Murph-owned Subscription
  mutation or pending-invoice retry loop. Web takes the member lock only to
  read and later revalidate the exact billing owner; Stripe retrieval and
  Portal-session creation happen between those short transactions. The session
  binds the exact Customer, Subscription, current licensed item, allowlisted
  target Price, and dedicated Portal configuration. A changed owner, scheduled
  change, pending update, legacy second item, or unknown add-on fails closed.
  Stripe webhooks remain the retry and local-reconciliation owner after the
  customer confirms the change; the unsigned return query is display/polling
  context only and never entitlement authority.
  Renewal scheduling also rejects `cancel_at`, paused collection, manual
  collection, and any existing schedule before it creates a new Stripe
  schedule, because those states do not have one unambiguous renewal owner.
- Stripe failure email reuses the shared operational Resend transport as a
  best-effort projection, never a retry or billing owner. Only an action owner
  schedules a metadata-only operation alert when a Stripe rejection actually
  aborts the complete billing action. Checkout owners cover mandatory price
  lookup, customer provisioning, saved-card preparation, and Checkout Session
  creation/resume; paid-plan upgrades, paid-trial transitions, and scheduled
  plan switches likewise report only after the complete provider-backed action
  fails. No individual provider call is a separate alert occurrence. Family
  replacement attempts rebind alert identity to the current
  attempt, while direct paid upgrades include the complete current-plan,
  current-Price, target-Price, and seat-count provider effect. Paid Family
  capacity changes reuse the exact Stripe capacity-update idempotency identity,
  and member-tier swaps reuse their persisted transition identity. Their
  already-applied, successful, and domain-only outcomes remain silent. An
  explicit
  group-sponsorship recovery owns a terminal provider rejection, but a
  no-charge capacity reactivation remains silent. The final Murph-owned Family
  redirect reports a blocking Session-read rejection only when the unique blind
  Session binding still names a current attempt; unknown, cleared, or stale
  public IDs remain log-only. The central diagnostic
  logger remains log-only because it also
  observes recovered reads and cleanup races. Provider adapters that translate
  a terminal Stripe rejection retain only the validated opaque request id in a
  frozen non-serialized correlation record,
  so distinct provider requests do not collapse onto the action fallback key;
  the client-visible hosted error still exposes presence only. The pure
  correlation parser introduces no Next or alert-delivery dependency into the
  general onboarding runtime used by production line sync and standalone Stripe
  tooling. Newly recorded, verified `checkout.session.async_payment_failed`,
  `payment_intent.payment_failed`, `invoice.payment_failed`, and
  `invoice.finalization_failed` receipts schedule event-scoped alerts; and only
  the first failed local reconciliation attempt schedules a reconciliation
  alert. Stable opaque operation-attempt and event-derived keys provide
  provider replay defense inside Resend's external idempotency window.
  Duplicate webhook receipts do not
  schedule another payment alert, later local reconciliation attempts do not
  schedule another reconciliation alert, and missing configuration or send
  failure cannot change the original checkout, webhook, retry, poison, or
  entitlement outcome. There is no new queue, cursor, retry loop, or persisted
  alert state.
- Positive Stripe payment email is a receipt-completion obligation, not the
  best-effort failure-alert projection. A positive `invoice.paid` amount whose
  billing reason is not `subscription_cycle`, or a fulfilled usage-credit
  Checkout or saved-card PaymentIntent, sends once after canonical
  reconciliation. All subscription-cycle invoices complete without a
  notification attempt. The existing receipt remains the only retry owner:
  missing configuration or provider failure leaves it claimable without
  rolling back billing, entitlement, or usage credit. A receipt-local sent
  marker is written only after provider success, while an event-derived Resend
  idempotency key covers response loss before that marker. Receipt replay after
  the marker must skip send and finish remaining work. Eligible payment
  categories reproduce their notification candidate on retry. When canonical
  billing succeeds, the notification and all existing post-canonical effects are
  attempted independently inside the same receipt owner. Both promises start
  before either is awaited, with concurrency bounded to one payment-email
  request plus the existing single post-canonical effect chain. Neither side's
  failure or provider latency suppresses or delays starting the other. While
  the marker is absent, a direct-paid runtime-recheck failure retains its
  existing persisted retry code even when notification also fails, because
  replay consumes that code to reconstruct the wake; the absent marker retries
  any reproducible notification candidate on the same receipt. For other
  simultaneous failures, notification keeps the receipt retryable if the other
  effect would otherwise poison it. Once marked, the other effect keeps its
  existing retry and poison behavior. When canonical billing commits activation
  mailbox items, their exact pointers are retained on the receipt in that same
  transaction. Every positive-payment attempt restores retained pointers and
  best-effort signals them through the existing
  activation-wake owner before notification work, even when provider success
  already wrote the sent marker. A rejected first wake can therefore overlap
  provider, sent-marker, or receipt-completion failure without losing the exact
  retry target or creating another activation. Subscription-cycle renewals,
  zero-dollar invoices, and no-charge plan changes complete without
  notification.
- Participant-derived hosted-group access is bounded by the shared seven-day
  observation lease. Provider rosters larger than the reconciliation cap cannot
  leave a participant authoritative forever: stale relationships age out.
  Authenticated Linq inbound can renew only an existing non-removed relationship
  for the currently resolved identity, and future provider timestamps are
  clamped to server time. Before denying a quiet route for an eligible verified
  sender, Web makes one bounded provider read and scans the full returned roster.
  Missing required roster proof is retryable; a partial roster establishes only
  presence. Complete verified game-room reads renew the same participant leases.
  Pre-read observation times and the complete-roster watermark prevent stale
  evidence from restoring removed access; removal wins equal-time conflicts.
  Web may create or reinstate exactly the authenticated current sender after
  the roster handle re-resolves to the same active hosted identity; otherwise it
  may renew only an existing active participant whose current identity still
  matches the stored relationship. Provider order and the assistant participant projection cap do
  not decide access.
- Linq participant add/remove context is a bounded optional sidecar on the
  existing routed group, not another work owner. Provider-event deduplication
  and optional staging run in one transaction under chat, owner, then route
  lock order. Established group messages and active-group edits likewise take
  chat ownership before participant/member or route ownership, so current Linq
  group transactions have one order across that shared lock pair. A visible
  signup handoff for an already-existing direct chat takes that same chat lock
  before its member row and rechecks live thread ownership under both locks. A
  direct-to-group takeover therefore suppresses the stale personal send without
  cycling against a concurrent group edit; a fallback that creates a new chat
  remains member-only because no chat exists to lock. The next ordinary group
  message cannot overtake a unique change after ledger insertion,
  and projection cleanup cannot deadlock against a labeled append. A unique
  addition atomically retains the existing anonymous
  route bit; a removal has no send or wake fallback. Identity and
  owner-address-book reads happen only on the
  participant webhook path, never on ordinary message ingress. Optional lookup
  failure falls back to handle-only context, optional staging failure preserves
  the addition bit, and duplicate events never restage. Address-book
  replacement/deletion takes the same owner lock and clears that owner's
  pending optional group-event buffers, so revoked labels cannot surface later
  and ordinary message ingress adds no query. Route-account lookup keys also
  reject Murph's own line when `is_me` is absent. Append and consume retain the
  existing 500 ms context-crypto bound.
- Linq and Telegram group ingress must use the same canonical current runtime
  AI-access decision as model execution before provisioning a group or
  admitting work for an existing thread container. Evaluate that decision at
  webhook processing time rather than the provider message timestamp, so a
  delayed event cannot cross a current capacity or suspension boundary. A recognized inactive
  Linq sender may receive recovery only when both the persisted route contact
  and the provider's current direct-chat audience match that authenticated
  sender before and after access resolution. Otherwise the group receives only
  account-neutral guidance, and unknown or suspended senders disclose no
  account state. Telegram may create or renew the exact active linked group
  sender's existing participant lease without transferring container
  ownership; delayed observations remain subject to the shared seven-day lease
  and future timestamps are clamped to server time before the canonical
  container decision is re-read.
- New Linq-group ownership preparation adds one bounded, non-retried provider
  roster read before the unbound-group transaction. The provider-proven roster
  admits at most 32 members. One request-local package then prepares candidate,
  canonical access, managed-line, narrow home-phone, recovery-intent, and exact
  selected-payload-root facts before `BEGIN`; it retains the observed failure,
  decrypts home-phone ciphertext only after access, managed-line, and routing-
  lookup eligibility are known, and uses set-based root metadata with at most
  four external unwraps in flight, and performs no provider or KMS work while a
  transaction or setup-row lock is active. Provider timeout or failure leaves
  recovery-backed ownership indeterminate and must return the existing typed
  retry before route creation. A completed empty, oversized, or non-group result
  cannot select another member's setup; no eligible intent or unresolved
  ambiguity otherwise preserves the existing active-sender decision. After the
  request-local existing-route and roster preflight, explicit suspension or
  health-data-consent withdrawal prevents route creation and setup outreach.
  Other inactive senders cannot become the fallback owner but do not veto a
  distinct active roster-matched owner. Unknown or inactive non-withdrawn
  senders reach the existing group setup handoff only after the prepared-route
  boundary returns no route. When first-contact admission enforcement is
  enabled, an unknown sender must pass that gate before setup outreach. The
  one-use setup claim and route creation share one transaction. Claim
  eligibility requires the complete live candidate set and sender precedence to
  match preparation before and after locking the exact winner; current access
  and consent, both managed lines, routing and setup ciphertext/root
  fingerprints, and exact replacement-line recovery authority are revalidated.
  A changed required fact may spend only the existing single typed fresh-
  preparation retry. Replacement-line ownership is pinned in request memory
  across that retry; a different fresh selection returns route-free. A
  selected-root, envelope, KMS/provider, signature, and authentication failures
  preserve the row for retry. Only successfully authenticated plaintext with
  malformed JSON or an invalid application schema is consumed after exact lock
  and revalidation. That exact terminal `invalid_payload` result may continue
  same-event fallback or ordinary handoff; claim races, authority changes, and
  transient failures remain route-free. The setup must cover the provider event
  time and remain
  unexpired at processing and lock time, so a delayed pre-arm event cannot spend
  a newer intent. Final ownership remains with the canonical route owner. The
  selected setup row stays locked until route admission finishes and is deleted
  only when that transaction creates the route; rollback and convergence leave
  it unchanged without a compensation lifecycle. A concurrent loser re-reads
  the canonical route and appends its distinct message there. The optional
  setup payload is encrypted and versioned. Exact candidate ciphertext and its
  referenced root are prepared before `BEGIN`; the transaction repeats
  authority checks, locks the winner, and accepts only an exact prepared match.
  Only successfully authenticated plaintext with malformed JSON or an invalid
  application schema is consumed as unavailable optional setup. Secure-box,
  envelope/root, KMS/provider, authentication, and stale-preparation failures
  roll back and preserve the row for the existing bounded retry owner instead
  of being misclassified as invalid payload. Hard-blocked-line recovery keeps the
  existing delivery attempt as its retry owner, awaits provider-accepted
  correlation before reporting send success, and treats an exact
  still-uncorrelated attempt as retryable rather than definitive absence. An
  exact pinned recovery retries immediately through the provider's stable
  idempotency key instead of inheriting the generic fifteen-minute
  pre-provider lease. Its claim compares and advances the existing `updatedAt`
  row version while preserving the original `attemptedAt` authority timestamp,
  so one concurrent replay wins without erasing proof that recovery preceded
  an earlier replacement-line event. An uncorrelated recovery provider error
  never locally settles the shared row; it remains in flight until accepted
  correlation or provider-correlated terminal evidence establishes an outcome.
  For a
  newly created route, sparse style is committed in the same transaction
  through the existing
  synthetic-member preference owner. Optional room context rides the existing
  activation wake; its fixed-page initialization is exact-replay idempotent and
  fail-open so it cannot block the accepted first group message.
- Current-chat naming is one on-demand provider read through
  `murph.group_chat action="read_chat_name"`. It uses the current durable route and
  existing bounded Linq or Telegram request timeout and does not retry, cache,
  reconcile, or add a state owner. Provider failure returns `unavailable`; an
  absent title or Linq-synthesized handle label returns `none`. New-group setup
  may continue unnamed after either outcome.
- Group-origin Telegram recovery retains three outcomes in the existing
  delivery owner. Explicit Telegram rate limits persist a retry time;
  provider-confirmed permanent 4xx rejection persists a recognizable definitely
  unsent result so replay retries only the neutral room response; and ambiguous
  no-response or non-rate-limit 5xx dispatch remains terminal and at-most-once
  for the private message.
- Foreground inbox/parser-backed daemon runs should favor restartable connectors with bounded backoff over permanently dead watch loops, while still keeping low-level restart behavior opt-in and always bounded by the owning abort signal.
- Networked assistant/provider/channel calls should set explicit timeouts, propagate caller abort signals, and only auto-retry request shapes that are replay-safe or rate-limit directed.
- Hosted Web Google Cloud KMS decrypts are replay-safe and use at most two
  whole-operation attempts. Each attempt retains the ten-second bound across
  Workload Identity authentication and the KMS RPC, while one 25-second
  aggregate deadline and the caller abort signal own the full operation. Only
  a local/provider deadline or provider `UNAVAILABLE` result may trigger the
  second attempt, after 100–300 ms of abortable jitter. Encrypt, sign, MAC,
  permission/authentication, quota, input, and integrity failures remain
  single-attempt and fail closed. The REST transport adds no retry loop; known
  connection failures and HTTP 503/504 without a valid Google status map to
  the same unavailable/deadline reasons. Google auth retries stay disabled. Retry, provider-response, and terminal-failure logs contain
  only the operation and outcome, normalized provider reason, exact bounded
  auth/RPC stage, attempt and aggregate budget state, per-stage elapsed
  milliseconds, workload-refresh presence, and provider-payload/AAD byte
  counts. A provider-response event records transport completion only; it does
  not claim decrypt recovery before plaintext and CRC integrity checks pass.
  These logs never contain credentials, resource names, AAD, ciphertext, or
  plaintext.
- The Web workspace checkpoint route loads the runtime signal owner only inside
  its existing post-response wake task. Importing the route must not initialize
  Temporal or KMS solely for an optional recheck. Signal success still precedes
  acknowledgement, and failed signals leave the durable recheck pending. One
  value-free log marks the first handler invocation per route module instance,
  separating startup from callback verification in platform log timelines.
- Hosted workspace checkpoint session-start and completion failures preserve
  cancellation reasons and extensible `Error` identity while adding allowlisted
  phases for write-fence acquisition, deadline-bound request headers, response
  body decoding, payload validation, and completion checkpoint recording.
  Session start and completion both split the request from response decoding so
  a no-headers timeout is distinct from a body stall or malformed JSON.
  Non-extensible
  errors are retained as the `cause` of the annotated error. The durable
  checkpoint failure record also includes the matching phase and measured
  session-start or completion elapsed milliseconds; a phase timeout is recorded
  only for a deadline-bound request/decode phase. These diagnostics do not
  add another checkpoint retry owner. Session start and completion use the
  configured commit deadline; no snapshot heartbeat controls that deadline.
- Successful authorized Web device-sync runtime snapshot responses serialize
  once and carry the optional `x-murph-device-sync-snapshot-bytes` diagnostic:
  the UTF-8 byte count of that serialized JSON, before transport encoding. The
  existing status, JSON MIME type, no-store policy, signed callback admission,
  body limits and payload are unchanged; errors and unrelated routes omit it.
  At the runtime control-plane decoder, snapshot invalid-JSON warnings also
  contain actual streamed body bytes (before text decoding), a finite MIME
  category (`json`, `html`, `text`, `other`, `missing`), body shape
  (`invalid_json`, `empty`, `null`, `array`, `scalar`) and byte-count comparison
  (`match`, `mismatch`, `missing`, `invalid`). Empty/nonobject snapshots emit
  one bounded shape warning per failed attempt. Only canonical nonnegative
  safe-integer markers yield a numeric expected count; raw headers, body text,
  parser messages, content hashes and new identifiers are never logged.
  Existing log schemas, retention and cardinality caps apply.
  Snapshot reads opt into the existing deadline-bounded single exact replay,
  in both direct and proxy transports. At the decoder, an already-rejected
  empty or invalid-JSON successful response becomes a typed incomplete-snapshot
  error only when that canonical producer count is strictly greater than the
  actual streamed bytes, after transport decompression and before text
  decoding. The retry predicate recognizes that error; complete valid JSON
  still reaches the existing snapshot parser regardless of a missing, invalid
  or mismatched marker. Missing/invalid markers, equal counts, overlong bodies,
  valid-JSON nonobjects and unrelated schema/parser failures do not acquire
  incomplete-response retryability. The marker is never an integrity or auth
  gate, and older Web producers may omit it.
  The same opt-in also permits the existing replay-safe request/body transport
  failures and HTTP `5xx`, even without the marker. Known `4xx` (including
  `401`, `403`, `408` and `429`), authority rejection, caller cancellation and
  request/body timeouts do not replay. Caller cancellation is rechecked before
  replay; both network attempts share the original configured total read
  deadline. Cost is at most one extra identical read-only snapshot POST to Web
  per call, with no added Worker body buffering, sleep, scheduler, cache or
  durable queue. Persistent failure still reaches the existing durable
  device-sync retry owner. No new log event or successful-body logging is added.
  Old consumers retain their prior durable-only recovery for these short
  bodies; either deployment order or rollback remains safe. A mismatch
  establishes a length discrepancy against the claimed producer count, not
  the corrupting hop. A match does not prove identical content, rule out
  equal-length corruption or authenticate a spoofed marker. This is bounded
  consumer recovery, not a fix for the underlying transport interruption.
  The existing Worker web-control response-received event for successful
  snapshots and those existing consumer decoding/shape warnings also carry
  `responseContentEncodingCategory` (`missing`, `identity`, `gzip`, `br`,
  `deflate`, `other`) and `responseContentLengthCategory` (`missing`, `valid`,
  `invalid`). These describe native Headers values at Worker header arrival
  and consumer decode failure, not wire framing or body completion. Encoding
  normalization examines at most eight characters; recognized single codings
  are case-insensitive, and empty, compound, unknown or oversized values are
  `other`. Length validation examines at most sixteen characters and accepts
  only canonical nonnegative safe integers (no leading zeros except `0`);
  no exact Content-Length is logged or compared to the producer byte marker.
  Native Headers normalization precedes these checks. Missing diagnostic fields
  mean an older emitter or an out-of-scope event, not a missing HTTP header.
  The two header classifications themselves add only two finite fields
  (eighteen possible pairs) on existing events: no extra log events, consumer
  success enrichment, body access, response replacement, requests, retries,
  sampling state or retention changes.
  Use a fixed start/end observation window of natural authorized reads and only
  existing private operation context to compare observations. Do not claim
  per-request matching when that context is insufficient. Different categories
  show different header observations; equal categories do not prove equal raw
  headers. Neither establishes byte completeness, a losing hop, or the safety
  of a future stream wrapper. Remove these two fields and their shared classifier
  once the framing/encoding prerequisite is characterized, or the bounded
  window yields no useful evidence; retained records expire under existing policy.
- Core tags `CANONICAL_WRITE_LOCKED` errors with a closed `details.lockState`
  (`active` or `stale`). Device imports retry only a real `VaultError` whose
  code and owner-supplied state identify active contention. The existing local
  job owner retains its backoff, attempt ceiling, lease and connection fences;
  foreground cancellation/yield keeps its existing precedence. Missing, unknown
  or malformed states, stale locks and other canonical failures retain their
  existing classification. Contention diagnostics use a fixed summary without
  lock metadata, paths, process commands or identifiers. This classification
  adds no lock cleanup, wait extension or retry owner; older errors without
  the discriminator remain fail-closed.
- Hosted artifact reads and uploads are content-addressed and replay-safe. Transport
  failures plus HTTP 408, 429, and 5xx responses carry typed retryability into the
  existing device-sync job owner, which requeues with its normal bounded backoff.
  A canonical device-sync checkpoint becomes retryable only after its existing
  exact-successor reconciliation also fails for a proven timeout or transient
  transport/status reason. Write-fence, lease, authority, deterministic 4xx,
  malformed-data, parser, and unclassified failures remain terminal; the runtime
  must not create a second artifact or checkpoint retry queue.
  The container's `createCloudflareArtifactStore` may replay an immutable PUT
  once after a classified response-less `fetch_failed`, `network`, or
  `cloudflare_rpc_destroy` transport failure. The `fetch_failed` case requires
  actual `fetch failed` error text, not merely a diagnostic TypeError category.
  It snapshots bytes before awaiting authority, reuses the same object identity,
  fence headers and original deadline header, and subtracts elapsed time from the
  second fetch timeout. A 100 ms delay plus a 100 ms margin must fit inside the
  earlier of that deadline and a one-second admission window from first fetch;
  the margin is checked again after waiting. Each request still live-validates
  the original fence at the Worker. Cancellation/timeout, known HTTP status,
  authority, deterministic and unclassified failures do not admit this replay.
  Two transport failures retain the typed upload failure and existing job backoff;
  only success enters the existing SHA dedupe cache. No new cancellation owner,
  timeout budget or retry queue is introduced.
  Separately, within an artifact PUT request only, `handleRunnerArtifactRequest` admits one
  repeat storage attempt for an actual R2 binding `put: ... (10001)` or
  `put: ... (10043)` Error, per the [R2 binding error contract](https://developers.cloudflare.com/r2/api/error-codes/).
  `createHostedArtifactStore` hashes and encrypts once and reuses the exact
  serialized envelope, authenticated artifact identity and user-scoped object
  key. Other store callers and generic crypto/storage writes remain single-attempt.
  A 100 ms abortable delay precedes a fresh live write-fence check. Cancellation
  before or during that delay, or before a repeat PUT, prevents the repeat effect;
  a revoked fence returns the existing 401 response. Both the checked-in and
  rendered Worker configuration enable `enable_request_signal`, required by the
  [Workers cancellation contract](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#enable-requestsignal-for-incoming-requests).
  Recovery admission ends at the earlier of ten seconds from route entry and the
  container's existing upload deadline, forwarded as
  `x-hosted-runtime-artifact-upload-deadline-ms`. The header only reduces the
  local window: absent headers retain the ten-second window for older callers,
  malformed deadlines suppress recovery, and later deadlines cannot extend it.
  Admission reserves the delay plus a 100 ms margin before waiting, and checks
  the remaining margin again after waiting and after fence revalidation. Initial
  authorization, crypto, body, encryption and first-PUT time consume this budget;
  no caller timeout is restarted or extended. The R2 binding PUT itself has no
  cancellation option: an already-issued write is awaited, never raced into an
  overlapping retry or detached task.
  Two failed PUTs rethrow the original failure unchanged to the outbound
  dispatcher. It awaits storage promises inside its existing error boundary,
  returning HTTP 500 with a bounded code, summary and allowlisted error name;
  the container retains typed retryability and durable device-sync job backoff.
  The outer error event keeps finite classification and route metadata, without
  forwarding exception objects, messages, causes or stacks. Existing artifact
  stage events retain the original R2 service code and recovery disposition.
  At this lower R2-storage layer, generic fetch or TypeError, unknown/non-service codes
  (including quota/rate-limit), HTTP/auth, lease, hash, body, encryption and
  client-abort failures do not admit recovery. Exhausted R2 errors and HTTP
  responses do not trigger the container's transport replay or multiply these
  storage retries.
  The existing structured artifact events add only `artifactR2Code` (10001/10043),
  `artifactStorageStage` (`r2_put`), `artifactWriteAttempt` (1/2), and the finite
  `artifactWriteDisposition` (backoff, recovered, exhausted, budget_exhausted,
  unauthorized, cancelled). They record the original service code, not raw
  provider prose. Recovery is reported only after the repeated PUT resolves;
  it is persistence completion, not a new production readback claim. Synthetic
  tests in `apps/cloudflare/test/runner-outbound.test.ts` prove HEAD, decrypted
  GET bytes/hash, exact ciphertext reuse, exclusion/cancellation/fence/budget
  behavior and bounded private metadata through the actual route/storage owner.
  Composed container-upload tests retain one fetch for R2 recovery/exhaustion,
  and prove at most two serial fetches for response-less transport recovery,
  same-SHA concurrent dedupe, response loss after persistence, unchanged fence
  authority, and decrypted original bytes/hash despite caller byte mutation.
  Container attempt metadata and transport classification remain private-safe;
  `packages/assistant-runtime/test/hosted-device-sync-runtime.test.ts` keeps
  collection/import behind the existing job backoff rather than a second loop.
  This is member-visible recovery, not a diagnostic-only change; its changelog
  fragment follows `apps/web/changelog/README.md` without claiming recovery from
  prolonged outages or bypassing permissions.
- Hosted device-sync provider cadence and local job continuation are separate
  wake domains. Web's canonical `nextReconcileAt` carries only the provider
  schedule consumed by the global due-reconcile sweep. The first durable
  mailbox append owns the direct Temporal signal. A later recovery bucket may
  record the same still-due tuple for bounded sweep suppression, but a duplicate
  append does not re-signal it: the shared mailbox-handoff sweep recovers a
  never-imported first signal, and the imported runtime work keeps its persisted
  retry timestamp. The bounded identities are one canonical schedule event and
  one durable mailbox item, not a new Temporal signal or provider execution in
  every recovery bucket. The canonical mailbox item/event already exists in the
  committed input workspace. Its read-only
  provider request classes run before checkpoint 1, which then durably captures
  the replayable post-pull/intermediate state. If checkpoint 2 fails to persist
  record/completion, a cold restore from checkpoint 1 may execute the same HTTP
  method/path classes again because the machine-local device-sync SQLite store is
  intentionally absent from the snapshot. This is bounded at-least-once replay
  of the existing work identity; avoiding it would require a new durable
  provider-effect journal or snapshot protocol, which this design deliberately
  does not add. While a runner is warm,
  an earlier queued-job wake reaches Temporal through the existing workspace
  `nextWakeAt`. Hosted provider scheduling runs only for the account named by a
  connection mailbox wake; only that wake may fetch its exact Web-owned dirty
  row or claim its account's local jobs. A runtime-authored dirty-remainder
  retry bypasses provider scheduling so cadence cannot refill the bounded local
  queue before the authoritative dirty payload is admitted, and retains its
  existing 30-second delay. Once all local jobs are terminal, the empty-job
  `retained_completion_fence` is due immediately instead: it preserves the same
  mailbox item and schedule-event identities, suppresses provider scheduling,
  and carries the provider cadence without publishing it before the fence
  checkpoint. A generic runtime
  timer admits neither
  dirty work, provider cadence, nor unrelated-account jobs. The connection-specific encrypted
  mailbox item stays pending while that account has queued or running work and
  is narrowed before checkpoint publication from the actual job rows to each
  manifest-safe payload/window, dedupe identity, priority, next retry time, and
  remaining attempt limit and consumed attempts, including worker-created child jobs. Recovery streams
  all queued/running rows for that account through one SQLite statement; it
  performs no credential decryption, external calls, concurrent reads, or writes
  while that cursor is open. Only the required manifest-safe retry hints are
  accumulated. Completed jobs and other accounts are excluded. The 100-job
  execution and dirty-admission budgets do not cap recovery: one completed job
  can create multiple accepted follow-ups. The existing workspace snapshot byte
  envelope bounds publication; recovery never truncates accepted work to a pass
  budget or adds another persisted queue. Dirty admission uses the same complete
  account stream to count capacity and relink already-owned jobs anywhere in the
  queue. Its dedupe map retains only identities from the bounded current dirty
  page; a full queue blocks new jobs, never acknowledgement of existing jobs. The same wake
  carries the provider's advanced cadence, but Web does not receive that
  cadence until the post-record checkpoint has made the exact completion state
  durable. On a later admission, the same-epoch retained wake may publish its
  already checkpointed provider cadence even while future history jobs remain.
  Publication is capped by both that wake hint and the current local provider
  cadence; this pass's newer cadence remains behind its next checkpoint. Missing
  or stale-epoch hints cannot advance the baseline. Exact pending jobs and their
  retry times keep their existing owner. Before exposing that completion record, the pass requires Web to
  accept the full local control-plane update. A version mismatch fetches the
  current canonical snapshot, rehydrates without re-admitting wake hints or
  dirty work, carries the same-epoch pass's provider cadence and dirty terminal
  evidence, and repeats the full update once against that fresh baseline; a
  second mismatch fails and retains the mailbox owner. A yielded pass retains
  its exact wake without completion eligibility. The post-checkpoint recorder
  then treats a fresh same-admission record as complete only when its normalized
  retained-job set is empty. A successfully reconciled, non-yielded current
  admission may publish checkpointed cadence and proof while future jobs remain,
  retaining their mailbox owner and exact retry time. Only an empty-job completion
  clears that owner. Publication requires a non-null wake epoch matching a current
  active connection; recording failures preserve the recovery record. The same-admission proof is
  intentionally transient: a restored record returns to the ordinary full
  reconciliation path. An epoch-less legacy record or a replaced, missing,
  disconnected, or reauthorization-required connection has no cadence authority
  and drains without a Web write.
  Companion upload admission permits at most 500 pending payload rows per
  connection after insertion; exact replay at that cap remains a no-op. The
  existing request-body, hydration-byte and 100-job execution limits remain
  separate, so the larger buffer does not enlarge a runtime pass. Dirty-payload
  hydration establishes the existing operation-scoped domain-root cache, so
  payloads sharing a root perform one envelope read and KMS unwrap for that
  user/domain/root identity. Per-payload authentication and row/byte limits still
  apply; subsequent requests receive a fresh cache and scoped keys are wiped
  on success or failure.
  Terminal failure uses the same replayable record. Web dirty rows separately
  remain authoritative until dirty resource/deletion jobs are terminally
  acknowledged. Because the device-sync SQLite store is intentionally excluded
  from hosted snapshots, a replacement runner rebuilds from those owners; it
  never projects local retry timing into `nextReconcileAt`. Per-connection
  mailbox ordering and scheduler scoping prevent a future retry for one
  connection from blocking or advancing due work for another. After
  post-checkpoint retention transfers an imported device wake to the local
  continuation owner, the existing runtime mailbox item carries that ownership
  through pending, sending, recording, retryable recording, and preemption
  transitions. The marker disappears only when the existing completion owner
  removes the item. Restore promotes the exact legacy pending retained-job shape
  to this marker so already-owned work is not stranded during rollout; all later
  ownership is marker-based rather than status-derived. Runtime checkpoint
  progress therefore keeps the first
  ordinary pending sequence as the handled-frontier blocker and separately
  publishes the sorted exact device-sync continuation sequences. The projection
  admits at most one owner per connection and is capped by the existing
  100-connection complete-snapshot hydration authority. A malformed owner,
  duplicate connection or sequence, impossible imported sequence, or overflow
  invalidates the whole projection: marked items remain ordinary blockers and
  Web receives no continuation owner set. A payload-retired duplicate is
  recoverable when that exact owner set names its sequence, independently of
  another connection's position in the global frontier. A later due webhook for that same connection may
  admit the older exact retained mailbox item so newly dirty data can enter the
  local worker without waiting behind a historical retry. At preparation, that
  selected retained owner absorbs already-queued, unattempted plain webhook
  hints and superseded scheduled ticks for its exact member, provider,
  connection, and connection epoch. A scheduled tick is superseded only when
  its explicit cadence is strictly earlier than the retained owner's; equal or
  missing cadence cannot prove reconciliation ran. A webhook's source occurrence
  time is metadata, so a future source timestamp cannot block accepted plain
  dirty hints or admission through their retained owner, including after restore.
  Scheduled ticks keep their time checks and retained jobs keep their retry
  deadlines. This transfers the hints to
  the existing durable continuation before dirty input is fetched; it never discards its provider jobs or backoff. A
  Same-epoch connection-established work may join this admission when its
  initial jobs have explicit identities and fit the existing pass admission bound.
  If a canonical Web job key collides with an older retained job, the incoming
  connection event scopes a new deterministic key before atomic transfer. This
  admits repeated source completions sharing a provider day-window key without
  overwriting the older cursor or retry deadline. Duplicate incoming identities,
  collisions with the recovered key, and noncanonical key collisions remain
  barriers. Producer payloads and replay identities stay unchanged. The atomic
  claim adds those jobs, preserving their
  original availability, to the existing owner's exact retry hints before
  removing the covered input. It carries the latest supplied scopes and later
  cadence hint; canonical snapshot hydration still owns connection authority.
  Foreground preemption, execution failure and cold restore retain the merged
  wake, including every older cursor and retry deadline. A distinct epoch,
  disconnect or reauthorization event, other explicit job, scoped manual request,
  recording or attempted item, unknown hint semantics, ambiguous job identity,
  or newer scheduled cadence remains a same-connection ordering barrier.
  A pristine same-epoch manual reconcile request with only its reason and
  optional occurrence hint also joins the owner immediately. Its atomic claim
  stores `manual_reconcile_pending` in the existing wake hint before removing
  the request. Hydration restores exact older jobs first, then delegates new
  manual jobs to the device-sync service. Recovery replaces that pending reason
  with `manual_reconcile` and the complete exact job set, so cold restore does
  not recreate manual roots or reset retries. Preemption before hydration keeps
  the pending reason; failed job creation keeps it retryable. Attempted requests,
  scoped or job-bearing manual hints, authority mismatches and caller exclusions
  remain barriers. These semantics require the corrected runner after the first
  pending-manual checkpoint; older runners cannot interpret that intent. Use a
  coordinated runner rollout with corrected restore consumers before enabling
  admission, and do not roll back below it while pending intents remain.
  New hints arriving after admission remain independently queued. On a newer
  dirty revision, the post-checkpoint acknowledgement directly advances the
  retained owner's next attempt when the retained job hints prove capacity;
  continuation therefore needs no leftover webhook signal. Every accepted dirty append advances that revision,
  including payload-only work accepted after the pass fetched its input, while
  ingress still coalesces mailbox delivery for an already-dirty connection.
  Revision inequality is therefore the existing authoritative observed-work
  frontier rather than a second scheduling state. Otherwise, the existing
  mailbox retention update atomically defers any unabsorbed legacy webhook to the retained retry,
  including payload-only backoff and a full retained queue that cannot yet admit
  distinct dirty work. Both wake projection and mailbox claim require a covered
  hint's persisted retry time to be due before it can admit a future retained
  owner. Fresh hints remain immediately eligible. A pristine plain webhook
  covered by a validated continuation with the exact same future retry is
  already transferred: post-checkpoint retention and idle/import retirement
  remove that redundant hint atomically without executing device work or
  changing the owner's jobs, deadline, or canonical dirty-state obligation.
  This also repairs restored snapshots containing deferred duplicates.
  Different deadlines, fresh/due hints, authority or ordering barriers, and
  invalid continuation projections remain independent pending work. Exact
  provider retry jobs remain intact until their existing deadline.
  The retired `fitbit_migration_successor_arrival` webhook hint carried no jobs
  or scopes and its Web producer returned a retryable admission after append.
  It may retire as a plain hint only through the existing pristine, same-epoch,
  exact-owner, equal-retry coverage path; the webhook transport retains the
  original event for re-admission. Unknown hint reasons remain barriers.
  The retained wake's job hints suppress provider scheduling,
  and each local job keeps its own `availableAt`, so these bounded passes neither
  run the later mailbox item out of order nor bypass provider backoff.
  Scheduled-reconcile successors do not grant admission. Per-attempt
  `device-sync.job_failed` telemetry has one owner:
  assistant-runtime maintenance emits it from the failed local job diagnostic
  before Web state application. Web persists canonical failure state and never
  translates state application or a persistence failure into another provider or
  job-attempt event. Dirty-ack persistence uses
  `device-sync.dirty_ack_persistence_failed`, outer maintenance uses
  `device-sync.maintenance_failed`, and activity scheduling uses
  `assistant.device_activity_automation_failed`; none increments the
  failed-attempt metric.
  Device wake preparation failures, including rejection of a generated
  continuation while persisting the system mailbox, emit
  `mailbox.system_processed` with `retryable_failed`, invocation context,
  mailbox sequence, and sanitized error text before retaining the prior work.
  The hosted wake reader accepts every manifest-owned field emitted into job
  hints, including calendar refresh, source identity, companion admission, and
  silent-source recovery fields. Producer-to-reader round trips must preserve
  those fields; rejecting valid continuation data replays the preceding wake.
  For `JUNCTION_ECG_RECORDING_BINDING_INCOMPLETE`, the existing failed-attempt
  event may also carry `junctionEcgBindingReason`, checked against the same
  finite service-owned reason set before generic log sanitization. Missing,
  malformed, and unknown reasons are omitted. Finite nonnegative integer counts
  bounded by the ECG sample limit plus one describe expected/actual recordings
  and samples, pages, total groups, provider-matching groups, instance-matching
  groups, and fully matching groups. `junctionEcgInstanceMissingGroupCount`
  counts provider-matching groups rejected because a requested instance had no
  group instance identity; provider-matching minus instance-matching minus that
  count gives present-but-unequal identities. Older producers omit it, and
  absence means unknown, never zero. It stays only if 24-72 hours of natural
  failures after producer convergence separate those diagnoses; otherwise a
  later reviewed change removes it. Empty collections, unmatched sources, and
  matched groups without samples have distinct reasons, evaluated after all
  bounded pages. `providerHttpStatusSource=local_validation` distinguishes the
  validator's status from a provider HTTP response. Identifiers, raw errors,
  URLs, paths, waveform values, and payloads remain excluded.
  Blood-oxygen normalization failures additionally report finite value-kind,
  numeric-range, and unit categories, never the reading or raw unit string.
  `number`/`numeric_string`, `negative`/`zero`/`fraction`/`percentage`/
  `above_percentage`, and `percent`/`ratio`/`missing`/`other` distinguish likely
  scale or sentinel problems without interpreting them as valid measurements.
  Missing, nonnumeric, and nonfinite values remain distinguishable. Service and
  hosted boundaries independently allowlist these categories.
  Sparse calendar intervals report the first failed predicate as a
  `sparse_interval.*` reason: source context, value, start/end presence or
  validity, interval ordering, day, provider, source type, or source instance.
  Historical producers may still report `sparse_interval.row_incomplete`.
  Strict sparse calendar refreshes collect the previous, requested and next UTC
  days with exact datetime bounds before selecting the requested source-local day
  with the importer resolver.
  Each collection is bounded to three single-attempt pages at 12 seconds per page;
  the three days run serially, yielding between days without publishing a partial
  replacement. Their existing job is available only after the full envelope closes
  (requested UTC midnight plus 48 hours), covering the normalizer's accepted
  offsets up to 24 hours. Source lifecycle is rechecked before canonical writes.
  Missing or malformed intervals remain strict failures; only valid neighboring
  days are excluded. A failed collection cannot produce an authoritative empty day.
  Source-day selection accepts the SDK's decoded Date endpoints through the
  existing timestamp normalizer before snapshot sanitization; string endpoints
  keep their original timezone semantics and malformed rows remain strict.
  Day mismatches additionally report the selected `normalizationDayBasis`
  (explicit calendar, timestamp calendar, source offset, vault timezone, UTC,
  or missing) and UTC/resolved-day relations (before, equal, after, or missing)
  to the requested day. These are finite categories derived by the existing
  day resolver, never dates, timezone names, offsets, or health values. Both
  service and hosted boundaries allowlist them on the existing failure event;
  event frequency and retention stay unchanged. `normalizationRecordExpanded` adds
  only a boolean (`false` for direct, `true` for expanded), derived from the importer entry iterator, to
  distinguish a direct rejected row from a nested-envelope expansion after
  source-day selection. It does not expose the envelope key or contents.
  Missing old fields mean unknown.
  Compare these categories over 24–72 hours of natural retries after convergence
  to distinguish window errors from calendar interpretation. Retain them only
  if they resolve that diagnostic question; otherwise remove them in a later
  reviewed change. The signal does not change acceptance or authorize replay.
  Value failures reuse the same fields: `below_range`,
  `above_range_up_to_10x`, `above_range_10x_to_1000x`, and
  `above_range_over_1000x` compare finite rejected values against the existing
  resource validator's inclusive upper bound; nonfinite and nonnumeric values
  omit the magnitude bucket. Sparse unit categories are the allowlisted
  `g`, `mg`, `ml`, `l`, `min`, and `s` symbols (case/whitespace normalized),
  `missing`, or `other`. These diagnostics never include raw values, unit text,
  timestamps, or source identities and do not alter admission or retries.
  The existing Web log reader accepts these scalar categories; only the runner
  image needs deployment. Aggregate by reason/range/unit after runner convergence
  to distinguish range or unit problems from incomplete source intervals.
  For Junction resource jobs, incomplete-normalization failures (including
  caffeine, water, and mindfulness calendar refreshes)
  and ECG binding failures retain the existing queued job beyond its initial
  attempt allowance, rechecking after 30 minutes. `validationRetryDelayMs`
  records that policy. Each such failure leaves at least the default five-attempt
  budget from that attempt, so a later retryable transport failure keeps ordinary
  bounded retries; consecutive non-validation failures consume it and terminalize
  normally unless the job independently retains accepted work until success.
  Warm restart and hosted cold handoff keep consumed queue `attempts`, including
  an in-flight claim. The hint still carries remaining budget as `maxAttempts`
  and absolute `availableAt`; restore derives the local total ceiling by adding
  consumed attempts. Legacy hints omit history and start at zero, and old readers
  drop the additive field without changing the remaining budget. Recovery stays
  inside the runner checkpoint; Web/Worker admission readers do not round-trip
  retained hints. The fixed validation cadence is unchanged, and all other
  retry timing stays owned by `computeRetryDelayMs` (capped at two hours).
  Complete-day and ECG binding validation still fail before
  canonical replacement. Numeric-zero blood-oxygen samples, including finite
  numeric-string aliases, are unusable and skipped; other invalid values and
  source/day validation still reject. A complete-source-day blood-oxygen response
  containing any zero publishes neither temporal artifacts/events nor replacement
  authority for that resource, preserving prior facets without a partial or empty
  replacement. Sibling resources remain independent, genuinely empty collections
  retain authoritative-empty semantics, and later valid responses replace normally.
  Ordinary blood-oxygen aggregates continue to omit zeros. Completing such a job
  means the response was handled, not that complete temporal coverage was certified.
  Other jobs can run during the delay. Existing
  disconnect, account-generation, and lease fences remain authoritative; this
  policy does not resurrect terminal history or change other failure codes.
  A persisted matching validation failure also preserves lease-reclaim and
  dedupe ownership after an interrupted retry; it never grants import authority
  after disconnect. Jobs without that failure retain ordinary lease exhaustion.
  Additive fields tolerate older readers. Updated runners are needed for the
  retained retry policy; rolling back can restore ordinary exhaustion.
  `device-sync.pass_finished` reports `deviceSyncBloodOxygen*Count` and
  `deviceSyncEcg*Count` across all retained job timings, independently of the
  slowest-job sample. Completed/failed job counts and applied/no-op/failed/unknown
  import counts distinguish useful progress from empty successful checks. These
  are pre-checkpoint observations; durable recovery still requires checkpoint
  evidence, and aggregate resource progress does not prove a specific day recovered.
  Inside a reconcile job's timeseries continuation, that binding failure is
  isolated to its resource: the unit records a `validation_incomplete` skip
  (same warn shape as an unavailable optional resource, with the real error
  code and reason token), withholds reconcile proof so the window is fetched
  again on the next reconcile, and continues with the other resources. One
  unbindable recording therefore cannot exhaust the whole connection's retry
  allowance. Standalone resource jobs keep their own failure and retry contract.
  Junction sync-result metadata preserves the existing historical progress and
  coverage keys before optional diagnostics when the 16-entry envelope fills.
  The provider owner supplies that priority to the shared sanitized merge for
  success, failure, and coverage composition. Patch values and explicit null
  clearing remain authoritative; secret filtering and size limits still apply.
  This prevents local metadata eviction from manufacturing a canonical apply
  conflict, without weakening Web's version or historical-progress fences.
  Workspace-owned device sync receives the base runner's receipt-capacity
  predicate, not the broader system-mailbox completion predicate. At 63 pending
  canonical receipts it yields, allowing an already-admitted write to finish.
  The system owner snapshots to clear receipt pressure and returns the retained
  device wake. A progressing history import can therefore span many invocations
  without failed jobs or new mailbox input. Its cooperative yield is labeled
  `canonical_receipt_capacity`; callers without a specific reason retain the
  `foreground` default. Outer abort and timeout reasons keep precedence. These
  diagnostic labels do not change foreground priority or retry ownership.
  Every hosted device-sync lane also enqueues a best-effort
  `device-sync.pass_started` marker before snapshot/provider work and a paired
  `device-sync.pass_finished` marker before returning or rethrowing. Both use
  the existing ordered runtime-log buffer and bounded invocation-end drain, so
  diagnostic transport never blocks provider start, foreground recovery, lane
  return, or checkpoint/retry handoff. Both carry the invocation attempt, lease
  generation, and workspace version in typed log columns. The terminal marker
  contains only bounded metadata: the last pass stage, outcome, elapsed time,
  processed-job count, checkpoint/retry presence, and a typed yield reason
  (`foreground`, `canonical_receipt_capacity`, `timeout`, `invocation_preempted`,
  `container_destroyed`, `outer_signal`, or `unknown`). It also carries up to 16 slowest claimed-job
  summaries with provider, job kind, code-owned resource class, outcome,
  attempt/job counts, durable-progress presence, total/provider execution time,
  provider time unattributed after subtracting measured callbacks, and measured
  connection-source read, credential-refresh, and canonical-import counts and
  durations. The service retains at most one pass budget of those summaries in
  memory, and the terminal marker declares both the observed count and whether
  the slowest-job sample was truncated. A persisted start without a matching
  finish is the queryable abrupt-loss signal and must be correlated with runner,
  container, and checkpoint events for that attempt. The pair remains
  best-effort: abrupt loss before the background writer flushes can omit either
  marker. These entries never include member/account/job identifiers, provider
  payloads, cursor values, provider responses, health values, or raw
  abort/error messages.
  This event taxonomy is a strict Web parser boundary. Shared workspace packages
  are build inputs, not separately deployed planes. Deploy the Web artifact that
  contains its parser first, then deploy and fully recycle the Cloudflare
  runner, verifying its exact fingerprint across the fleet. During that window,
  Web accepts and ignores the legacy optional `failureDiagnostic` apply field from
  old runners. New runners stop producing that redundant field. Keep the
  compatibility parser until no old runner can send it, then remove it in a
  separate change. Roll back the runner first and verify the old producer is
  active before rolling Web below the new event codes.
  The focused WHOOP regression fixes one canonical schedule-event identity and
  one durable mailbox-item identity. The fixture first commits the clean input
  workspace through the production v2 checkpoint bridge. The initial incident
  pass then fetches that mailbox item, runs four distinct read-only method/path
  classes, writes four artifacts, and creates the machine-local SQLite execution
  record. Its production v2 post-pull archive plan observes the live SQLite store,
  omits it from the archive, and retains the durable system-mailbox state. The only
  injected failure rejects that v2 snapshot checkpoint, leaving the exact clean
  input ref as the last committed snapshot. At 00:05, production v2 restore of
  that committed ref starts without the SQLite execution record, reconstructs the
  pending obligation from durable mailbox authority, observes exactly one replay
  of the four provider classes (eight requests total), and makes three successful
  recovery checkpoints. After provider work, a heartbeat-only version conflict
  leaves canonical cadence at 00:00; hydration preserves the same-epoch pass's
  06:05 provider cadence without re-admitting work. The second checkpoint
  durably records completion, the same admission publishes 06:05, and the third
  checkpoints mailbox removal. There is no third provider pull or empty
  completion runtime. A redundant later bucket at 00:10 returns idle with no
  wake and performs one bounded
  post-publication convergence checkpoint; the following 00:15 bucket is fully
  quiescent. Within the measured incident window, the proof records six
  checkpoint attempts, five commits, one injected failure, and no provider work
  after the single four-class replay.
  Future provider cadence remains projected as the workspace follow-up wake and
  is recorded with a system-mailbox checkpoint handoff; once that cadence is
  due, only a connection mailbox wake may admit it, so a generic runtime timer
  cannot self-rearm from stale local cadence.
- Generated-delivery cleanup is fail-closed on an untrusted outbox or malformed
  staging structure, but a trusted active reference whose file is already absent
  does not make unrelated regular files ambiguous. Snapshot maintenance counts
  that missing reference, retains every observed active file, prunes the safe
  remainder, and emits only bounded counts, byte totals, and a closed failure
  code.
- A successful hosted checkpoint gets one best-effort, wake-raced vault-share
  projection opportunity before device-sync dirty acknowledgement or the next
  complete device-sync-only maintenance prefix. A conversation wake preempts
  immediately and leaves acknowledgement replayable. On a cold start that
  restored ready durable effects, a pending durable effect whose publication
  deadline has passed preempts the same way, so the dirty runtime publishes
  before the projection restores and captures a snapshot; the restored replay
  still runs before that publication. Projection errors remain
  fail-soft to the completed personal import and foreground reply, but they do
  not consume the existing dirty or system-mailbox recording obligation; that
  owner reuses its bounded device-sync continuation before acknowledgement.
  One invocation-owned projection resolves scopes, restores the committed snapshot
  into private scratch, and captures records in a worker thread. It never reads
  the live mutable vault. Conversation wakes release the foreground wait without
  canceling or draining scope lookup, capture, or publication; the task continues
  across replies. Only one projection may run at a time. Shutdown or exact host
  abort stops admission, terminates an active capture thread, and drains an active
  delivery before invocation release. Scratch cleanup follows worker exit. A
  partial or failed offer leaves the existing dirty or recording obligation
  replayable; no separate queue or retry owner is added. The invocation retains
  runner ownership until the real proxy-to-Web response is terminal. Web owns a
  finite effect deadline for each delivery, stops admitting destination
  replacements on deadline or request cancellation, and gives the final
  database transaction only the remaining deadline. The runtime creates one
  absolute effect deadline and forwards it unchanged to the proxy and Web;
  neither hop restarts the budget. Runtime-to-proxy and proxy-to-Web transport
  timeouts add a fixed settlement margin. The proxy marks a response only after
  receiving the actual Web response. A transport failure or unmarked
  proxy-local response remains ambiguous, so invocation ownership stays
  occupied until the absolute effect-deadline-plus-margin boundary; a marked
  Web response settles immediately. Web returns the terminal scope-failure code
  only when an explicitly typed missing ingress-root envelope proves one
  destination is unavailable independently of later scopes. The same sequential
  owner records an aggregate error and continues those scopes, preventing that
  destination from starving a healthy suffix while retaining the dirty or
  recording retry obligation. Unknown crypto/provider failures, access queries,
  database or transaction errors, deadline exhaustion, an unmarked response,
  transport loss, and owner-ending conditions stop the undispatched suffix.
  Abort, shutdown, and normal
  finalization join that same owner before a successor invocation or the
  existing continuation may retry. No projection stage continues detached.
  Every delivery carries the committed source workspace version bound to those
  bytes. Web encrypts first, then briefly locks that existing workspace row
  before the final share replacement; a delivery older than the current
  checkpoint becomes a no-op, so wake-raced work cannot finish last or read
  successor-owned vault state. After a successful ordinary-mode delivery, a
  compatible runtime stores the generation token, captured content digest, and
  delivered source workspace version in portable assistant operations state. A
  later ordinary refresh may skip delivery only when Web reports that every
  active destination in that returned generation is materialized at the same
  published source version and that version, token, and digest match local
  state; missing local state, a new token, mixed destination versions, or a null
  snapshot falls back to delivery.
  This ordering adds no projection retry queue, group wake fanout, persisted
  projection watermark, or second freshness owner.
- A group sender's daily-metric report is admitted under one deterministic
  mailbox identity derived from the exact accepted input, date, and metric.
  Web serializes admission with the existing current-sender authority read;
  an exact payload replay returns accepted while a changed value or unit fails
  closed. Mailbox import deterministically upserts one canonical `manual`
  summary observation at noon on that civil date in the personal vault's
  timezone. A replay must match the full canonical record or blocks as a
  conflict. The same system-mailbox item retains a
  `vault-share.projection` post-checkpoint obligation, so already-granted group
  snapshots refresh only after the canonical write checkpoints and projection
  failures reuse the existing recording retry. There is no new scheduler,
  correction queue, projection watermark, or Web health-value owner.
- One projection opportunity performs one active-scope read and at most 98
  sequential projectable-scope deliveries from the closed registry. Each Web
  delivery request replaces at most 25 destination snapshots. A larger exact
  scope continues through stable destination-ordered pages; the runtime keeps
  at most one scope-resolution or delivery request in flight, so destination
  cardinality increases total sequential work without increasing transaction,
  crypto, or request concurrency. One destination's typed missing-root failure
  continues to later scopes sequentially and leaves the aggregate attempt
  failed. An unknown or shared-infrastructure error stops the remaining
  destinations and scopes, bounding a dependency outage to the current failed
  replacement attempt.
  Deadline exhaustion, foreground wake, exact host abort, or shutdown finishes
  only the already-started scope; and the
  existing continuation cannot retry until that request reaches its server-owned
  terminal boundary. Repeated
  wakes may admit conversation work but cannot start another projection. Each
  successful replacement records the exact source-workspace version on its
  share row. A retry that restarts without a cursor therefore skips only rows
  already replaced from that same source version, while a newer checkpoint
  makes every older marker stale. First materialization independently advances
  through the existing null-snapshot marker. The full active generation token
  remains cohort-wide on every page, and revoke or regrant clears the progress
  marker, so pagination never weakens authority or generation freshness. Each
  replacement still adds one source-workspace row lock/check at its final write
  boundary. The runtime starts no concurrent per-scope or per-share
  transactions, and publication wakes no destination group runtime. Ordinary
  load is proportional only to scopes and destinations with active grants.
  Boundary tests derive the 98-scope and 25-replacement page bounds from the
  owning registries, prove ordered peak-one delivery/replacement work and retry
  progress, and assert the per-replacement encryption, two access checks,
  source lock, exact-generation update, and stored source-version marker.
- Store-owned device-sync dirty writes use a private prepare-then-commit
  boundary: the dirty store derives the credential-independence authority bit,
  compresses, and secure-box seals each payload before opening its transaction;
  no caller can supply a prepared ciphertext or classification bundle. A
  consent-gated webhook or companion admission first performs a short
  member/connection/source authority check, then prepares through the same
  request-local, non-serializable dirty-store capability outside every database
  lock. The final transaction reacquires the canonical member/connection locks,
  re-reads consent and exact connection/source authority, and revalidates the
  dirty-marker snapshot and, when payloads exist, device-domain root before
  inserting them. For prepared payloads only, monotonic sibling ingress may
  advance the marker while acknowledgement stays unchanged and the marker
  remains pending. Under the existing dirty-row lock, the store then locally
  opens and reseals the already-compressed envelope against the new commit
  revision, retaining its opaque payload id and classification. Each admitted
  webhook has at most two resources and companion admission has one; rebinding
  is serial, adds one local authenticated open/seal per payload and no datastore,
  KMS, provider, compression, or classification calls. A previously missing
  marker may converge only onto an owned pending row with processed revision
  zero. Owner, acknowledgement, deletion, clean-state, and root drift still
  require the full replan. The stored ciphertext format and read-time AAD stay
  unchanged, so existing readers and rollback writers remain compatible.
  A clean-to-dirty wake similarly uses an ingress-root capability prepared
  outside the locks. Drift permits one full replan with a fresh root cache;
  repeated drift fails retryably. Withdrawal may commit while ephemeral
  preparation is in flight, but the final consent re-read then rejects without
  durable dirty, receipt, signal, trace-completion, or mailbox state. The
  steady-state connection-replacement path reads no payload and uses set-based writes only.
  Web ingress logs `device_webhook.transport_selected` once after preflight,
  with `transport`, the finite decision reason (`provider_not_enabled`,
  `body_too_large`, or `queue_enabled`), and raw body byte count only.
  `device_sync.prepared_write_drift` records operation, attempt budget,
  exhaustion, and a bounded cause (domain root, dirty marker/owner/acknowledgement,
  contention, or admission/wake preparation); a successful replan records
  `device_sync.prepared_write_recovered`. The store's
  `device_sync.prepared_payload_rebound` describes an attempted rebind, not
  transaction success. Correlate these records within the Vercel invocation
  and its HTTP result; no event/account/member identity, headers, raw exception
  details, or health payload enters these diagnostics. A future retryable 503
  can therefore be attributed without reopening private payloads. After deploy,
  inspect bounded 5xx counts and drift exhaustion alongside transport reasons;
  rebinding followed by a successful response is expected burst convergence.
  Nullable rows from mixed-version writers are the bounded transitional
  exception: replacement classifies at most 800 rows after taking the existing
  member lock, re-reading health-data consent, and locking the dirty marker.
  It then compare-and-sets the marker and deletes credential-scoped payloads
  set-wise in that transaction. Reconnect and acknowledgement therefore both
  lock the dirty marker before touching payload rows.
  A larger nullable backlog commits only its bounded classification annotations
  before the existing reconnect retry. Connection credentials and epoch, marker
  reset, payload deletion and OAuth claim resolution wait until classification
  is complete. Exhausting the request retry budget returns the existing retryable
  error with annotation progress retained for the next request. The OAuth
  callback must not run failed-setup replacement cleanup for this outcome:
  the old connection remains intact and the exact consumed claim retains
  unresolved provider authority behind the existing replay/recovery fence.
  Every pass reacquires authority and consent; classification never precedes
  that fence.
- Connection upsert prepares its device-domain encryption root outside the
  member transaction, after advisory member and health-consent admission. The
  transaction repeats admission under the member lock and retains exact
  provider-application, connection ownership and refresh-lease checks. At the
  credential-write boundary it commits/revalidates the exact prepared root and
  seals tokens and account identity locally; KMS never participates in those
  credential writes while locks are held. A competing root winner retries via
  the existing bounded upsert owner with a fresh attempt-scoped cache. No
  caller-supplied ciphertext, new key owner or cross-request cache is added.
- Queue-enabled provider webhooks verify once, freeze a versioned prepared
  event, and encrypt before any Postgres read. Raw provider signature headers
  and payload bytes do not enter Queue state. Web retries enqueue once
  only when fetch reports a network failure before returning
  a response. The retry reuses the exact encrypted envelope and transport id;
  canonical prepared-event deduplication covers a lost acceptance response.
  Each attempt retains the configured control timeout, with at most two calls.
  HTTP rejections, invalid responses, cancellation and timeout are not retried
  here. Exhaustion still returns retryable 503 without synchronous fallback.
  The prepared event enters the existing
  Cloudflare Queue consumer configured for batches of 100, five-second
  collection, concurrency one, ten retries, and an encrypted DLQ. The consumer
  decrypts outside Postgres and partitions Web callbacks by exact UTF-8 size at
  or below the 2 MiB callback ceiling and by at most 100 entries. Web admits the
  prepared entries through the existing canonical ingress with at most four
  independent provider-account lanes, one serial event attempt per account
  lane, and no trace-processing lease until that exact event starts. It never
  reruns a provider verifier whose secret, parser, or replay window may have
  rotated. The original receipt instant remains the signature and audit
  instant. Only `accepted` and `duplicate` results ack one Queue
  message; all failed, missing, malformed, tampered, ambiguous, or unavailable
  results retain only that encrypted message for retry and DLQ recovery.
  Batch completion logs distinguish source-readiness failures with bounded
  reason counts derived only from the admission owners' fixed messages.
  Unknown messages map to `unclassified`; logs retain no exception message,
  provider payload, or event/account identity. These counters do not change
  admission dispositions or create another retry owner.
  Current provider registration, connection epoch/status, consent, source
  lifecycle, and provider-application authority are revalidated at admission.
  When an authenticated canonical Junction source attribution targets an active
  shared connection whose exact source row is absent, Web creates only the
  existing owner's disconnected candidate at the frozen receipt instant under
  the health-data admission lock. It then follows the ordinary provider read
  and final locked authority recheck; inactive or ambiguous provider state
  leaves the candidate disconnected and the encrypted message retryable.
  Apple Health source-registration observation first captures an ephemeral
  exact authority proof under the existing member-plus-connection admission
  lock, releases the transaction before provider I/O, then re-enters the same
  owner to exact-match connection, public application, stored-account, and
  source epochs before committing source activation, receipt state, dirty
  work, mailbox/signal effects, and trace completion together. Determinate
  authority loss consumes only the trace; missing or ambiguous reads, a
  credential change during provider I/O, and provider registration that is not
  yet active remain retryable without mutation.
  No provider call runs inside a database transaction and no additional
  authority owner or durable fence is introduced.
  Every emitted prepared-event schema decoder remains readable through the
  maximum Queue/DLQ retention and redrive horizon, just as old transport keys
  remain decrypt-only until those encrypted envelopes are proven drained.
  Queue is transport,
  not device truth, and cannot weaken consent, source, setup, reconnect,
  disconnect, trace, dirty-payload, mailbox, or Temporal authority.
  A separate five-minute SQLite Durable Object monitor reads only native Queue
  metrics from the main transport and encrypted DLQ. It pages immediately for
  any DLQ backlog or a main message at least 15 minutes old, and after two
  consecutive metric-collection failures. A two-minute persisted run lease
  coalesces overlapping cron deliveries. Incident sequence, exact pending body
  and idempotency key, latest typed observation, and the last successful page
  time survive restart. A failed page retries with the same bytes and key on
  the next five-minute scheduled check, and every newly opened incident admits
  its first page independently of an earlier incident. Only successfully
  delivered repeat pages in one continuously open incident are paced to one
  hour. Only acknowledged delivery to both configured operator chats clears
  pending state; an incident closes only after the pending page is cleared and
  both Queue observations are healthy. The monitor persists no
  webhook ciphertext, provider identity, member identity, or Queue message id.
- Junction Link setup remains retryable and inert until either a proof-verified
  browser callback completes or hosted Web verifies the exact prepared source
  has only the literal status `connected` in Junction's current provider list
  after an authenticated, source-attributed webhook. The webhook is only a
  reconciliation trigger. It
  cannot confirm setup by itself. Hosted recovery rechecks consent, shared-app
  binding, connection epoch, credential epoch, source epoch, and disconnect
  fences before it commits `source_confirmed`, source admission,
  callback-equivalent source-scoped initial work, its mandatory mailbox
  handoff, dirty state, and trace completion in one locked transaction. The
  initial handoff is required even when dirty state already exists. If its
  post-commit Temporal signal fails, the existing scheduled mailbox-handoff
  sweep selects one exact unconsumed `device-sync.wake` pointer per user and
  retries from mailbox truth without scanning dirty rows. A pending webhook
  without that exact provider proof releases its trace claim and returns a
  retryable not-ready response while the current persisted setup remains live.
  Each delivery uses the trace claim's single processing-attempt instant to
  recheck that lifecycle. Once the same persisted setup is expired, a later
  delivery completes only the existing trace before provider I/O and
  acknowledges the event without dirty state, source admission, last-webhook
  freshness, signal, mailbox, wake, job, canonical-health, or setup-state
  mutation. After pending-setup classification, both hosted lock owners use the
  frozen receipt only for established-event ordering: a current `connectedAt`
  later than that receipt completes the trace before provider I/O or
  source/dirty admission, preventing prior-connection work from inheriting
  replacement authority. Manual reconcile, due scheduling, ordinary queued
  jobs, and sync-success promotion apply the same account phase gate. After a
  shared account is `source_confirmed`, a new target source does not move the
  account back into a pending phase. Its `DeviceConnectionSource`
  remains `disconnected`, and source-attributed webhooks, dirty-state commit
  races, and provider pulls fail or exit without admitting target data until
  callback completion or the same provider-verified hosted webhook admission
  reaches the runtime-owned admission boundary. Shared ingress marks every
  account persistence request with the
  closed `replace` or `preserve_established` policy; hosted Prisma and local
  SQLite apply the same shared predicate inside their persistence transactions,
  so neither adapter may reinterpret a source addition as an account reconnect.
  Hosted admission commits the source, signal, and mailbox work in one
  transaction; local admission commits the source and initial jobs in one SQLite
  transaction. Shared ingress never performs a second source write. A missing,
  disconnected, or newer account makes the callback fail and leaves the source
  disconnected. An older callback also fails while a newer source start remains
  pending. Once another independently valid Link state completes, however, a
  later completion represents another provider registration lifecycle: hosted
  admission advances the source epoch and reopens only its schedule-time history
  coverage because Junction exposes no durable registration generation.
  Established siblings continue normally.
  Starting or retrying the source first attempts target-only provider cleanup;
  a cleanup warning blocks the new link instead of adopting an ambiguous
  linkage or revoking sibling sources.
  Ordinary hosted removal follows the same target-only provider boundary. Web
  marks the selected connection-source row with a disconnect fence under the
  existing connection mutation lock, performs provider revoke outside the
  transaction, then rechecks the parent, credential, and source epochs before
  committing only that source as disconnected. The fence rejects late callback
  admission and hosted-runtime source projection until a fresh explicit connect
  clears it. Provider failure restores the captured source lifecycle and returns
  a retryable error; it does not disconnect siblings or the parent account.
  Connection-wide historical reset remains the explicit broader operation.
  Repeated removal performs target-only provider cleanup again, and a Link
  callback rejected after provider completion uses the same two-phase source
  claim to remove authorization recreated by an obsolete Link. A newer Link is
  not issued while exact-source cleanup is in progress. A start carries its
  exact pending source epoch through provider Link creation and rechecks it
  before OAuth-state persistence and response; a concurrent newer disconnect
  makes the Link unreachable instead of returning stale authorization.
  If obsolete provider completion races an in-flight Disconnect or source-start
  cleanup, it advances that exact operation's source epoch and performs another
  idempotent target-only revoke. The initiating operation follows the newest
  same-purpose claim before returning, while separate start-cleanup and user-
  disconnect phase codes preserve the intended terminal state.
- Every Junction extended-history root freezes its package-owned resource
  policy generation in the existing durable job payload and root dedupe
  identity. Yielded and retry-delayed continuations preserve both; an
  unversioned queued or leased job remains generation 1 after an upgrade. Only
  a terminal chain whose admitted generation matches the current resource
  policy may certify coverage. A packed coverage matrix from an older
  generation is stale and reopens the current obligations. This keeps the
  rollout fence in the existing queue, scheduler, and account-metadata owners
  without another repair loop or lifecycle manager.
- Junction historical backfill and non-yieldable full jobs finish inventory,
  summary, profile, and historical scheduling once. A yieldable full reconcile
  instead commits one configured normalization-safe summary unit per full-job
  continuation before entering the existing timeseries continuation. Compatible
  summary continuations reuse inventory and source projection within one worker
  pass, keyed by connection/source lifecycle and bounded collection policy;
  failures and history discard reuse. A new inventory read is one attempt capped
  at eight seconds, accepts at most 64 provider rows, and its source projection
  reads the current local source set once before at most 64 serial upserts.
  Populated summary admission still reads live sources after the provider fetch,
  independently of provider cardinality or inventory reuse. Empty summaries have
  no canonical records or authoritative deletions, so they skip import; bounded
  empty summary units also skip the import-only source read and advance their
  existing continuation. Historical and timeseries coverage checks are unchanged. Ordinary units contain
  one resource and allow at most three sequential pages with one eight-second
  request attempt per page.
  Sleep and sleep-cycle remain one canonical unit so
  stage-owner suppression sees both resources; their one-attempt page timeout
  is five seconds, bounding the paired six-page worst case at 30 seconds. A
  typed provider failure therefore reaches ordinary job backoff before the
  hosted device-pass cancellation can release it as an unclassified
  yield. Full-job timeseries work groups up to 16 consecutive complete units
  of the same resource into one durable job, stopping before another unit
  after five seconds or foreground/abort notification. Each import still owns
  one complete UTC day under the three-page, single-attempt bound. Page-heavy active-
  calorie and heart-rate days deterministically retry as complete UTC hours;
  no partial aggregate or vendor cursor is persisted. A resource change, window
  adaptation, workout-stream continuation, or future retry returns to the
  existing queue. The scalar suffix survives restart; failure within a batch
  may replay its bounded canonical prefix through the idempotent importer.
  Unscoped reconcile batches consolidate lifecycle checks for empty,
  non-authoritative timeseries windows into one fresh source read before
  returning any terminal or continuation progress. Nonempty imports retain
  their fresh checks. Missing or reconnected sources and unavailable final
  reads fail closed; no source authority is cached across executions. Backfill,
  source-scoped work, and authoritative empty-day replacements retain their
  existing checks.
  `summaryResourceCursor`,
  `summaryPhaseComplete`, `timeseriesCursor`, and `timeseriesResourceCursor`
  identify the next complete unit without changing job dedupe identity. The
  deployed v1 resource envelope is read only at this provider boundary,
  validated exactly, and projected immediately to its active scalar resource;
  new successors never write the envelope or consult its completed-resource
  names. Every partial continuation preserves `lastSyncCompletedAt`; only
  terminal current full work may advance it.
- Extended historical Junction resource jobs reject locally known stale source
  epochs before provider inventory discovery. Inventory discovery reads connection
  capabilities, not health samples. One fresh post-discovery source snapshot
  governs both local projection and admission before the health-data request;
  it also catches revocations newer than the hydrated local state. Import and
  terminal progress retain their existing fresh source checks. Intermediate
  precise-history segments omit reads used only to queue an epoch-bound
  continuation: empty segments skip the post-fetch read, while imported segments
  skip the post-import read. Each continuation must pass fresh admission before
  fetching health data; see `../docs/device-sync-hosted-control-plane.md`.
- Junction summary and workout import preparation share their fresh post-provider
  source read with historical evidence evaluation through pure admission helpers.
  Terminal historical segments retain post-fetch authority and recheck after an
  actual canonical import. Reads are never reused across provider fetches,
  stream candidates, or job executions.
- Junction workout streams stay inside that existing resource/day continuation
  owner. Before the workout index, the existing control-plane current-import
  admission predicate intersects with the current Junction provider inventory
  so disconnect-fenced sources stay blocked while non-disconnected recovery
  states can use currently advertised workout-stream capability. No eligible
  source completes this optional resource without index or stream egress;
  mixed-source indexes discard ineligible or unattributed workouts before
  candidate progress is computed. An exact clear-unsupported HTTP 400 skips
  only that candidate; ambiguous or request-shape HTTP 400s remain terminal.
  Existing optional HTTP 404/422 candidate handling is unchanged. One admitted
  workout index yields serial exact-workout SDK reads; each response
  has an 8 MiB cap and reduces before import to one compact overall
  feature plus at most 64 fixed-distance splits. The stable workout/source
  identity and source update version form one authoritative facet set, so a
  newer correction withdraws omitted splits. Only reduced duration, distance,
  heart-rate shape, cadence, power, speed, and split scalars cross the importer;
  raw points, coordinates, provider arrays, and full curves never enter job
  state, evidence, or canonical samples. The rebuildable query projection
  groups live measurement facets once by the existing hashed workout resource
  identity and stores them in provider-scoped wearable activity summaries.
  `wearables activity list` reads those summaries by date/provider without
  hydrating the full projected vault. Its public `workoutFeatures` carries only
  the source provider, activity type, start time, unit-bearing compact overall
  scalars, and live splits; provider workout IDs and source-instance IDs remain
  internal. A structurally valid empty timestamp array is a no-feature result
  for that reconcile: it performs no canonical import, completes the current
  candidate so the window can advance, and schedules one exact-day resource
  replay 24 hours later. That replay remains owned even when an older backfill
  day or the oldest rolling-reconcile day leaves the next reconcile horizon;
  its explicit guard prevents another delayed replay. The day-scoped dedupe key
  coalesces multiple empty workouts to one replay, so a bounded backfill can add
  at most one replay per admitted day while keeping the existing 32-workout
  serial cap. Existing canonical facets remain untouched. A stream above the
  admitted sample limit remains a terminal bounded-cardinality failure.
- Companion Apple Health metadata and WHOOP overnight summaries recheck their
  exact source inside the health-data admission lock and again before runtime
  import by rereading the durable source row rather than trusting the queued
  account snapshot. Explicit Apple Health SDK connect captures the exact source
  epoch before token mint and creates a pending epoch afterward only when that
  proof remains current. A signed source-registration lifecycle event with no
  timestamp instead rereads Junction's live provider list after trace claim: an
  unchanged pending epoch plus a live target commits connected, while a fenced
  source or disconnected parent triggers target-only cleanup. Receipt or
  record-occurrence time is not substituted for registration proof. Source
  observation runs after the webhook attempt owns its trace so duplicate or
  losing attempts cannot change authorization. WHOOP summary provenance remains
  `whoop`, but admission uses the Junction `whoop_v2` lifecycle source. Resume,
  omitted intent, stale
  events, and background work never clear the source fence.
  SDK sign-in chooses its provider connection from a limit-plus-one metadata
  projection of id, lifecycle status, and setup phase. Selection never opens
  credential ciphertext; connect and resume mutation owners still revalidate
  the exact selected connection and source authority.
- Snapshot lifecycle diagnostics classify ordinary and default-processing wake
  timestamps as `omitted`, `none`, `invalid`, `due`, or `future`, with signed
  millisecond offsets measured when built. Negative means overdue. These describe
  the requested checkpoint; only the finished event's `webCheckpointAccepted`
  establishes Web acceptance. Malformed timestamps and raw wake reasons are
  never copied into these fields.
- Direct turns start Linq and Telegram typing when the model request fires, at
  the existing local Codex `turn/start` notification after thread setup. One
  handle covers retries and records inputs admitted before and after that start.
  Groups start typing only when a finished message draft enters the reply hold; no-reply and
  reaction-only drafts stay silent. Reconsideration that drops the message stops
  typing immediately; one that retains it keeps the session. Non-held group
  notifications and scheduled turns stay silent. Only direct Linq
  media requiring attachment evidence may start during import; its preparation
  handle passes to the turn without another start. Text, reactions, and edits
  wait for the model request. Direct iMessage adds one bounded burst-coverage
  read after a 500 ms grace, measured from the first typing request. A
  confirmed tapback holds typing until final-answer start or the same request's
  30-second deadline. Preparation hands off this same gate. Other results fail
  open within a one-second lookup budget. Terminal delivery closes the gate
  before finalization; direct iMessage turns send a provider stop after the reply, because a deferred start can overlap it, guarded by the existing per-chat claim. Provider execution and delivery never await
  this gate or late cleanup.
- Web records `orchestration.ingressConversationIsGroup` on the existing ingress
  trace with the deferred webhook receipt, using the wake's resolved directness.
  The typing monitor excludes boolean `true`, including queued groups and
  no-reply outcomes. Missing or malformed facts retain existing alert behavior;
  reply-latency and progress monitors are unchanged.
- Per-message typing alerts independently measure the direct member's wait through the
  earlier of accepted typing and provider start for direct Linq; Telegram uses
  accepted typing only. The threshold is strictly over 3 seconds for a warm
  workspace and over 8 seconds for a cold workspace. Linq waits start at the
  exact provider event bound by the member's mailbox dedupe identity, never
  after the Web route's receipt instant, so
  time before the route runs, such as a fresh Web instance boot, counts.
  Without that event, and for Telegram, the wait starts at route receipt.
  Mailbox acceptance remains its existing timestamp; it never substitutes for
  either start.
  For unanswered Linq inputs, the latest accepted message in the same chat
  resets the silence start between that start and the selected observation
  (or the missing-observation check). A reply does not exempt subsequent silence.
  An accepted reply linked to this exact input suppresses an alert only when it
  precedes the selected endpoint. A slow provider start still alerts if a reply
  follows it without typing. Existing hashed provider-event and
  blinded chat keys establish the exact conversation, including reactions whose
  synthetic message identity differs from the reacted-to message. Later edits
  or receipts cannot change an older input's origin. Another chat cannot reset the clock,
  and another member cannot supply prior-typing evidence.
  An earlier accepted typing session covers arrival until its linked reply or
  five-minute expiry, then silence resumes from that endpoint. Missing correlation,
  failed sends, and sends after the selected endpoint cannot reset the clock.
  Provider start is never evidence of active typing for another input.
  Missing observations retain a 30-second telemetry grace from the silence start;
  observed endpoints use the strict warm/cold threshold. Frozen emails retain the
  receipt and silence-start timestamps, plus the provider event's creation when
  it preceded receipt; older records retain their original text.
  Frozen details retain actual typing separately from the measurement kind and
  timestamp. Direct Linq typing-provider failures no longer alert when runtime
  start was fast; reply monitors remain unchanged. Telegram retains its
  exact-input typing observations and existing thresholds.
  Accepted-typing persistence waits for competing short trace-row writes in the
  detached callback; other retry-backed milestones keep skipping locked rows.
  Transport exceptions use the existing two retries (250 ms and 1 second), and
  exhausted acceptance reporting emits only channel and input count. No provider
  or delivery operation waits for this diagnostic persistence.
  A restore completed before the message arrived, or an explicit reused restore,
  identifies warmth. This includes later messages within an invocation that
  originally started cold. Missing warmth evidence uses the 8-second cutoff and
  is labeled unconfirmed; deployment version, rollout convergence, canary identity,
  access changes, other incidents, and quiet hours do not suppress these alerts.
  An exact member-bound mailbox item with recorded `ai_usage_denied_at` is
  excluded: its wait reflects denied AI admission, including typing observed
  after a later recovery. The same bounded query reads that existing mailbox
  fact without adding per-input queries or suppressing other inputs for the member.
  An exact trace with no recorded typing acceptance or provider start and a valid
  `terminalNonReplyCommittedAtEpochMs` is also excluded: intentionally completed
  silence creates no remaining typing obligation. The marker must be a bounded
  JSON integer at or after receipt, acceptance, and input staging,
  and no later than evaluation. Missing, malformed, future, or stale markers
  preserve ordinary alerts; provider execution and observed slow typing remain
  alertable even beside a valid terminal marker, which can also record provider
  failures. This classification never consumes mailbox work or
  changes the independent reply/progress monitors' checkpoint-publication checks.
  Linq and Telegram acceptance milestones stay asynchronous. The engine's
  existing turn handle retains the original provider acceptance timestamp for
  the initial accepted-input journal and subsequent pre-provider or live-steered
  admissions. Eligible, unconsumed direct Linq attachments may start that same session
  after durable input staging, while model admission still waits for settled
  evidence. The existing per-chat claim retains one preparation handle; the
  validated turn takes it only through the same provider-fetch authority,
  rebinding cancellation without another start or a reset session budget.
  Preparation uses the invocation cancellation signal, not the temporary import
  pass signal: a completed import yielding to foreground work must not stop its
  admitted indicator before turn handoff.
  Import failure cancels only an unclaimed preparation. Terminal non-reply
  completion also cancels the exact input's preparation in the same runtime;
  invocation cleanup drains its remaining unclaimed preparations. A canceled
  preparation settles any pending provider start and stop before a successor
  turn starts typing. These best-effort effects never gate model admission,
  never stop a handed-off turn, and retain the existing full-session cooldown.
  Cleanup identity is independent of optional latency telemetry. Provider acceptance,
  never staging or a claimed target alone, supplies the retained timestamp.
  Its readiness promise covers admission before or after typing starts without
  a foreground telemetry wait. Telegram uses the same provider-start boundary. Failed
  starts and stopped, aborted, expired or failed provider handles supply no new
  evidence. Linq's existing provider cooldown is unchanged. Signup's
  direct-only early Web typing hint is also retained, so neither produces a missing-typing
  false positive. Provider-accepted Web instant replies carry their existing
  delivery identity and original inbound mailbox ID as in-memory telemetry
  context into the post-response trace writer, including completed webhook
  replays and failed wakes. Its one existing accepted-delivery link call covers
  at most two deduplicated candidates: the original input and accepted outbound
  echo, with a null reply runtime attempt and unchanged member, suspension,
  lane, and write-once guards. The actual wake/checkpoint and ingress timing
  writes still observe the echo. Trace writes remain optional and best-effort;
  no telemetry failure blocks ingress. Sends without provider acceptance gain
  no accepted link.
  Callback arrival order cannot replace an earlier acceptance.
  No acceptance observation after 30 seconds is eligible as missing evidence;
  the existing five-minute alert cron provides fallback evaluation, while staged
  and accepted-typing callbacks evaluate their exact inputs after responding.
  Each read selects at most 1,001 violating rows, queues 1,000 with one
  conflict-safe insert, and immediately attempts at most 50 sequential sends.
  The existing operational alert recovery drains remaining/failed sends. A stable
  trace-derived identity and immutable metadata-only body in `HostedLinqAlert`
  deduplicate each message independently, without an incident-wide cooldown.
  The scan covers the seven-day ingress-trace horizon; sent alert identities
  expire after 30 days through bounded hourly retention. Unsent alerts remain
  recovery obligations. Emails contain channel, timings, workspace class, and an
  opaque alert reference, without member identity or message content.
- Attended progress guidance distinguishes quick work from a growing sequence.
  Several edits, substantive checks, or repeated repairs warrant one brief update
  before continuing; already-visible elapsed time can prompt an update around
  twenty seconds without adding polling. Quick replies and routine setup stay
  quiet. Groups retain their one-update limit, and unavailable/background routes
  gain no progress delivery authority. This is model guidance, not an automatic
  timer or a guaranteed first-response deadline.
- The hosted reply-latency operator alert remains one singleton incident owner.
  Fresh conversation mailbox rows that the existing Web AI usage gate
  intentionally denies receive one assign-once timestamp at the mutating
  reconciliation or mailbox-fetch denial boundary. The database-timed write is
  bounded by the observed replay floor and conversation high-water, happens
  before fallible usage-notice delivery, reuses the existing mailbox work
  owner, and cannot fail the gate. The monitor excludes only chronologically
  valid stamps with no execution evidence. It derives one effective latency
  origin from ingress, staging, provider, delivery, and consumption facts
  before applying its 24-hour window, bounded scan, or delivery/provider
  grouping. Candidate admission unions trace identities from five independently
  time-indexed ingress, staging, provider, delivery, and consumption branches,
  then exactly hydrates those traces before chronology, origin, grouping, and
  the 20,001-row truncation probe. Retained history outside the window therefore
  does not participate in the cross-owner candidate scan. Post-denial execution
  is measured from its earliest milestone even
  when the original ingress is older than the window. An unblocked row sharing
  the same reply remains alertable. The existing seven-day ingress-trace cleanup
  retires a trace only after both its original ingress and latest activity are
  stale, so a resumed trace survives quiet-hour deferral without making
  inactive traces unbounded. Slow completed alerts classify the larger
  accepted-to-provider-start or provider-start-to-visible-response boundary
  without guessing across missing or invalid chronology. Unresolved alerts
  separately count missing terminal evidence and terminal non-replies that
  still lack durable checkpoint acknowledgement. Checkpoint lifecycle telemetry
  exposes the bounded exact-item batch count plus whether that selected batch
  contains the exact conversation frontier, without logging identifiers. The
  plan/start/failure phases prove only local selection; a finished event
  separately says whether Web accepted the checkpoint. Only the accepted
  frontier combination routes an unconsumed row toward downstream Web stamping;
  the count alone never chooses an owner.
  A separate hosted runtime-progress singleton uses the mailbox owner's live
  item retention/expiry semantics and clean-handling lane high-water to catch
  error-code-independent stalls. Conversation rows with a non-null
  `consumed_at` are terminal and are excluded before both head selection and the
  lane's `COUNT(*) OVER()`; system-lane selection remains unchanged. An exact
  conversation head with accepted delivery or committed terminal reply/no-reply
  evidence may wait through its recorded checkpoint-publication deadline. The
  completion must be at or after admission (or usage-resume origin) and no later
  than now; absent, malformed, or expired evidence retains the original age.
  The existing signed latency callback records successful outbox delivery against
  at most 64 exact answered mailbox IDs per request, scoped to member, channel,
  and runtime lease. Email staging now uses the same trace owner as Linq and
  Telegram. Delivery telemetry is detached, uses the original sent timestamp,
  and shares the finite three-attempt diagnostic retry budget. Idle deadline
  updates cover all three channels and preserve stale-lease rejection. These
  facts never acknowledge mailbox consumption; the checkpoint retains ownership.
  A system head ages from its accepted mailbox creation time.
  Imported `member.activated` and `device-sync.wake` work may defer their alerts
  while the active default-mode runtime owner matches the latest foreground
  trace's attempt and lease generation. The workspace system-mailbox progress
  generation is an independent counter and never binds this evidence. That trace must prove a terminal
  reply or no-reply after the system head and last workspace checkpoint, with an
  unexpired runtime-owned checkpoint deadline. Read only the newest trace through
  the existing member/acceptance index; never fall back to older evidence when
  that trace is incomplete. Expiry restores the original system-head age. This
  grace respects foreground priority without treating a device import or a
  future retry wake as completion. Other system kinds, unimported heads, retired
  owners, generation mismatches, and already-published completion retain normal
  stall classification.
  Lane high-water reads select only sequence and update time; they never fetch
  inline or externalized mailbox ciphertext.
  Import and unrelated
  checkpoint or wake changes cannot reset that clock. The independent device
  and assistant wake projections remain scheduler inputs, not per-item progress
  evidence. Advancing the canonical handling frontier exposes the next live
  head's own age. A mailbox can be clear after durable transfer into a retained
  operation; this monitor does not establish that retained device work completed.
  An active runtime is otherwise
  anomalous when the resulting oldest live item beyond that high-water remains
  pending for at least 15 minutes. Eligibility uses the canonical
  runtime AI-access decision, including current thread-container participants,
  so inactive or consent-withdrawn people are excluded without suppressing an
  authorized group runtime. A valid conversation usage denial with no later
  execution evidence is also excluded; resumed work ages from its earliest
  post-denial staging, provider, or accepted-delivery milestone. A consumed
  conversation row is never usage-resume evidence because it is no longer a
  candidate. The reader bounds the raw ordered candidate scan at 20,000 rows
  plus one truncation probe before runtime-access and usage-denial exclusions;
  exclusion-heavy populations therefore set `scanTruncated` instead of causing
  an unbounded scan. Its persisted state and email contain aggregate
  runtime/lane counts, pending counts, timings, invalid/truncated evidence, and
  system-lane diagnostics only. Those diagnostics classify device-sync heads,
  full/partial/head-unimported/unknown workspace import coverage,
  imported-but-unhandled item counts, and assistant/device-sync/other wake
  ownership. An imported sequence above durable high water is unknown and
  contributes no imported-but-unhandled count; equality is full coverage.
  They never contain member, mailbox, phone, message, trace, or exception
  identifiers. A newly built alert or reminder whose claim commits also
  schedules, after the response, at most 20 subject-scoped
  `mailbox.progress_alert_sampled` runtime-log entries for its oldest sampled
  stalled lane heads (see `docs/hosted-runtime-log-database.md`). Retries that
  reuse a persisted message never record a new sample. The observation is best
  effort: missing entries are not evidence, and it never gates delivery.
  The existing terminal runtime-invocation log records
  the public runner release SHA, result status, selected wake, and derived
  system imported/handled/first-pending sequences, including returns that
  require no checkpoint. That return reuses the current system-mailbox state
  for wake selection and progress, plus this processing mode's existing import
  watermarks; it adds no checkpoint or diagnostic I/O. When an item holds the
  system frontier, classifier evidence is a one-code array: `wake_not_device_sync`
  for other work, `continuation_projection_invalid` when the authoritative
  device-continuation projection fails validation, or `continuation_owner_missing`
  for a device item left outside a valid projection. No pending blocker means
  null evidence. This diagnostic consumes the existing ownership projection;
  retry times, job hints, status, and post-checkpoint records are not a second
  continuation predicate. The projection's binding validation, cardinality,
  continuation sequences, and handled frontier remain authoritative. The
  progress and latency incidents rearm independently, so one
  continuous anomaly cannot hide the first alert for the other. A continuing
  progress incident also becomes eligible for one fresh aggregate reminder six
  hours after its prior successful email plus stable bounded jitter. The
  existing health reread, send lease, and singleton compare-and-swap apply
  unchanged. Each fresh reminder claim persists a new
  generation identity and exact body before provider entry; an ambiguous retry
  reuses both and therefore cannot acquire a new provider effect. Successful
  delivery advances the send boundary that schedules the next generation. The
  latency incident retains one email per continuous anomaly, and both monitors
  recover silently.
  Retained device imports have three independent aggregate incidents on the
  same cron: no saved continuation progress for 15 minutes; four starts or outer
  cancellations within 20 minutes with fewer than two saved progress passes;
  and a lower-priority notice after an hour of continuously observed runnable
  backlog. The runner derives runnable counts from the existing queue and returned
  continuation availability; running jobs and missing/invalid availability remain
  runnable. Only a completed/yielded pass with a complete queue sample and zero
  runnable jobs in both sources can prove deferral. The notice applies the same
  matching-checkpoint and continuity rules to this runnable signal. Cycling
  detection uses that same runnable summary: a matching accepted checkpoint
  proving deferral ends the cycling window, so subsequent webhook starts cannot
  accumulate against future-scheduled jobs. Local deferral without that checkpoint
  cannot clear an existing runnable window. Stall detection retains all pending
  retry obligations, including scheduled jobs, so an overdue wake still exposes
  a stalled import. Failed, missing,
  malformed, truncated, or legacy runnable evidence falls back to the existing
  pending signal. This additive reader deploys before the runner; remove its
  legacy fallback only after old producers and the two-hour observation window
  drain. Clearing the notice means no continuously observed runnable backlog,
  not proof that every retained import finished.
  Routine wake RPCs are not starts. Each pass carries a versioned SHA-256
  `deviceSyncConnectionKey` binding its member and hosted connection. Pending
  queues, progress and recovery are evaluated per connection, then affected
  runtimes and starts are counted once. A healthy connection cannot clear or
  reset another connection's pending work. Applied imports or a changed valid
  continuation fingerprint with processed work are credited only after Web
  accepts a checkpoint from the same attempt; an empty local queue likewise
  requires that acceptance before recovery. Continuation changes and empty-queue
  recovery require a completed or yielded pass: a failed pass has no returned
  continuation, and its checkpoint preserves the incoming retry obligation.
  Positive pending evidence and separately applied imports remain valid.
  A checkpoint reaches only the connections observed in that attempt since its
  preceding checkpoint; each
  pass adds at most one checkpoint reference. Runtime restart counts use the
  shared ordered timeline without copying it for each connection.
  Unknown queue metadata does not clear pending evidence. Legacy or malformed
  connection keys are excluded: they cannot prove connection-owned progress or
  recovery. The additive reader can deploy before the runner, but complete
  coverage starts only after keyed pass observations arrive. A gap over
  15 minutes resets continuous-backlog evidence; a silent queue remains eligible
  when its canonical device wake is at least 15 minutes overdue; planned idle
  time does not consume that allowance. Recent observations bypass that wake
  grace for stall detection only while the latest connection pass lacks its
  own accepted checkpoint. Proven unsaved continuation progress receives a
  15-minute publication allowance from the earliest outstanding productive pass
  since saved progress. Further passes and restarts cannot refresh that allowance;
  unrelated connections and unkeyed attempts cannot grant it. An unchanged
  checkpoint does not count as import progress; once accepted, the canonical wake
  controls stall eligibility.
  A latest owned pass proving that no retained jobs are runnable also receives
  publication time when the canonical device wake is not overdue. Its allowance
  expires 15 minutes after the oldest outstanding pass for that connection,
  across attempts; repeated deferrals and restarts cannot extend it. Only the
  matching accepted checkpoint removes an outstanding pass. Runnable or unknown
  queue evidence and overdue wakes retain conservative stall detection unless
  the connection is awaiting its active foreground attempt's recorded checkpoint
  publication deadline. The bounded workspace read selects only the latest
  ingress trace in the observation window, matches the active default-mode
  owner's attempt and lease generation, and requires a completed foreground turn
  with a valid unexpired deadline. It does not fall back to an older trace when
  the latest evidence is missing or invalid. This grace applies only to unsaved
  progress or a latest pass proving no runnable work, with all outstanding passes
  owned by that same attempt. It ends at checkpoint acceptance or deadline expiry;
  an older unsaved attempt, another connection's runnable no-progress work, and
  a saved overdue queue remain eligible for alerts. The runtime may extend its
  deadline after another foreground turn without resetting import progress.
  No additional persisted state or runtime protocol is introduced. Deferred
  publication never counts as saved progress. Cycling and backlog detection use
  runnable observations within the same 15-minute continuity window independently of the
  wake, so eligibility cannot
  lapse before the evidence itself resets and a continuing incident reminds
  instead of re-alerting after the next pass. The backlog notice also requires
  an observation inside that window when the wake is overdue; stale pending
  evidence is a stall question, not an active backlog. Current runtime-access eligibility is reread before
  send admission. The diagnostic reader projects booleans and typed identifiers
  in memory from at most 50,000 relevant log events over two hours for at most
  1,000 active connection owners. It never selects full log payloads. Truncation
  and read errors fail the cron without resetting an incident to healthy.
  Each observation uses at most four serial primary reads and one isolated-log
  read, with no transaction or crypto/provider work. One initial observation
  plus at most three serial pre-send rereads bounds a scan at 16 primary and four
  log reads, plus the existing bounded singleton incident writes and at most
  three serial email sends. Each condition uses independent six-hour reminders,
  send admission, provider idempotency and silent recovery. Only the import
  stall bypasses quiet hours; cycling and healthy backlog notices defer.
  Outbound paging requires the shared Resend operational-email sender and
  recipients plus a valid IANA operator timezone; it never falls back to
  Linq/iMessage. The shared policy suppresses sends from 11 PM through 7 AM
  local time unless a monitor explicitly opts into immediate quiet-hour
  delivery. Durable runtime-progress and retained-import stalls opt in because waiting
  can widen a stuck execution loop; runtime-latency and allowance alerts retain
  quiet hours. The owner applies stable bounded jitter after quiet hours and
  after every provider attempt. No retry, reminder, or post-healthy recurrence
  may call the provider less than ten minutes after the prior attempt or
  accepted-send boundary. A
  retry that may already have succeeded preserves the exact body and current
  generation-scoped idempotency key. The key does not vary with mutable email
  configuration:
  within Resend's idempotency retention window, identical retries deduplicate
  and a changed payload under the same key fails closed instead of acquiring a
  second send identity. The monitor does not claim provider-side exactly-once
  behavior beyond that external retention window. Distinct incidents vary
  through current aggregate evidence and checked-at time, never random padding
  or synonym churn. Fresh health and operator-time rechecks precede the one
  exact monitor-row-version compare-and-swap that admits provider entry, increments
  attempt count, and advances the provider-attempt timestamp. The same version
  fence makes a stale recovery coalesce rather than report healthy after a
  concurrent incident cycles back to the same status. Recovery or quiet hours
  before admission leave attempt state untouched: a known-unsent first alert
  later builds current evidence, while an ambiguous prior attempt retains its
  exact body, key, and pacing boundary. After provider entry, healthy scans
  coalesce against the bounded four-minute send lease until the attempt settles
  or expires; only then may that persisted incident become healthy. Both
  monitors share this lifecycle while retaining distinct state rows, subjects,
  bodies, and incident-scoped idempotency namespaces.
- Hosted managed-automation reconciliation persists retry generation in the existing workspace checkpoint owner. Only eligible, explicitly retryable failures receive the bounded 30-second, 2-minute, and 10-minute backoff sequence; unclassified or permanent failures are logged without manufacturing another wake, and a later successful pass clears the retry generation.
- Managed automation ownership is exact-seed and route-authority based. Built-in seeds without an explicit scope default to `member`; member seeds run only on personal/direct routes, while `authenticated-group` seeds run only on live non-direct Linq/iMessage or Telegram routes. Group email is excluded. Reconciliation archives every nonterminal wrong-owner built-in record, including paused records, while already archived records and caller-supplied unscoped custom seeds retain their prior behavior. Claimed static built-ins and registered dynamic identities resolve immutable ownership by automation id before lifecycle hooks and revalidate the same owner and live route before provider admission, tools, delivery, and commit; editable tags, slugs, titles, and instructions cannot acquire authority. Permanently retired built-in IDs are not seeds: reconciliation archives matching persisted records and claimed occurrences fail closed before lifecycle or model work. The post-onboarding choice point is the one registered dynamic member identity. Dynamically generated experiment-lifecycle seeds remain on their existing path until their separately coordinated owner exposes an exact resolver. Immutable personal-memory and group-room-model IDs still exclusively select silent maintenance policy and its provider-admission replay barrier.
- The unfinished-onboarding follow-up is one finite daily-local automation with exactly three local-day opportunities, anchored to its original first occurrence and closed at 3:00 PM on day three. Member activation is the sole enrollment owner: it persists canonical onboarding start at the activation timestamp and carries any available direct route separately from the optional welcome. Every newly built activation wake emits enrollment intent, defaulting genuine member activation to enrolled; the synthetic group-thread container producer explicitly opts out so it can initialize its vault and room model without acquiring personal onboarding state. A missing intent remains enrolled only for compatibility with pre-deployment wakes. Standard Linq welcome and Linq instant-start therefore share the same seed; an established Telegram direct thread can seed while its welcome remains suppressed. Route-less Telegram activation stays silent, and ordinary managed reconciliation may create the same canonical automation only after a later deliverable direct route appears and only inside the original activation window. Activation-path write failures retry through the activation mailbox; route-later failures reuse the existing bounded managed-setup wake ladder. Canonical slug idempotency prevents duplicates, while completed, expired, group, and archived follow-ups stay closed. No receipt lookup, channel-specific state, queue, or scheduler is another correctness owner. Migration recognizes PR 1203's exact one-shot, the older exact recurring fingerprint, and the bounded original legacy fingerprint; it preserves the one-shot's stored occurrence, derives that record's recurring local minute from the occurrence, preserves an existing daily-local minute instead of rehashing another identity, bounds a fresh recurring predecessor from its creation time, archives an established predecessor whose original three-day window already elapsed, and never restarts an old account from the current maintenance time. Conversion first leaves the source as a finite `at` schedule, durably binds that occurrence in canonical runtime state, and only then exposes the daily-local schedule, so a partial write cannot run on the signup day and normal managed reconciliation can finish a staged conversion. Each occurrence reads canonical onboarding authority before provider entry and again before tool, delivery, and commit boundaries. Queue-only delivery carries the automation revision into the existing outbox authority fence, which re-reads onboarding state at external provider entry; completed state makes the intent terminally stale, while unreadable state fails closed with `ASSISTANT_ONBOARDING_AUTHORITY_UNAVAILABLE` and remains retryable only inside the finite window. When an obsolete predecessor intent settles authority-stale, the hosted post-delivery owner re-reads cron status, preserves the resulting retry wake, and suppresses the generic delivery-failure input because the cancellation was intentional. The latest in-turn lifecycle read replaces the occurrence's earlier diagnostic snapshot. Metadata-only hosted logs identify seed, reconciliation action, persisted-versus-missing state source, status and timestamps, schedule window, model decision, delivery outcome, and run outcome without creating a second correctness owner or storing message content.
- Personal memory consolidation and reminder availability are independent: memory remains a Mon/Wed/Fri 03:00 local one-shot model turn whose exact managed id alone receives the host-owned `murph.member_memory` state tool, uses the shared restricted maintenance configuration, emits no member message, and needs no separate permission profile; native control requests do not become another memory owner and their effects are suppressed by the host in this lane. Availability is a deterministic stage of the existing hosted background automation pass. It skips exact-time automations and connected reads when no eligible snapshot is due, processes at most 100 due reminders per pass, derives the fixed seven-day request, rejects incomplete or unsupported provider results, normalizes timestamps, and applies the suffix only when the automation version and exact calendar account binding observed before the read still match. A clean empty read writes an empty timestamp-only snapshot. The pass derives the earliest next refresh from canonical `generatedAt`, makes the snapshot due at 23 hours, and persists that deadline through the existing workspace checkpoint and Temporal timer owner, leaving one hour of headroom before delivery's 24-hour evidence limit without a retry queue, separate scheduler, or second state owner. Foreground conversation admission aborts an in-flight connected-app read through the existing background-maintenance signal; ordinary runtime shutdown remains its fallback. A failed, partial, disconnected, or concurrent refresh leaves canonical instructions unchanged and delivery fail-open. Changing a reminder to an exact-time schedule atomically converts it to fixed delivery and removes its availability source, account, and snapshot. Scheduled delivery uses evidence only for a non-exact-time schedule while the current policy/source/account binding remains exact and the snapshot is canonical, unexpired, and covers an occurrence scheduled within 24 hours of generation. The host strips that data-only suffix before any provider turn. Disconnect or provider revocation stops successful future refreshes but does not synchronously cancel the current short lease. Policy removal or account replacement invalidates it immediately; a missed first refresh remains pending and delivers normally, while missed later refreshes age out.
- The post-onboarding choice point is installed as one ordinary managed one-shot after answered onboarding. Its original window begins 21 local-calendar days after completion and expires seven days later. Maintenance gives an eligible older member one future same-weekday occurrence instead of dropping all pre-existing completions or sending a late catch-up immediately; once installed, that occurrence remains anchored. Claim and queued delivery revalidate canonical answered-onboarding authority so a successfully read reopened, declined, manual, or replaced completion state cannot send. An unreadable or malformed authority document is availability failure, not revocation: the existing cron or outbox owner retains and retries the same occurrence or intent within its finite window. The restricted provider attempt uses a fresh ephemeral one-shot process with committed session history and preserves the ordinary provider resume state. A current-home Linq correction derives the conversation locator from the canonical route participant lookup key, including email-keyed routes, with member phone identity only as a legacy fallback. The occurrence otherwise uses the ordinary scheduled notification path and its existing retry, outbox, session, and tool owners. A model skip consumes the one-shot normally and never creates a nag loop.
- Closed integration-ingest Brotli months may be absent after a hosted restore.
  The existing media-reference catalogue is their inventory; referenced bytes are
  verified before a history reader proceeds, or the read fails retryably. Idle
  maintenance never fetches absent history. New cold references require a month
  older than the UTC month of now minus 10 days. This keeps a newly closed month
  inline for 10 full days, exceeding the routine 7-day provider lookback and
  avoiding repeated thaw/re-upload cycles. Compression is separate and waits 16
  days after month end. Snapshot reconciliation keeps cold references even after materialization;
  it never applies image/video TTLs or prunes canonical cold objects. Receipt replay
  still resolves only the preimages it needs; ordinary startup does not fetch cold
  months. Historical device imports remain writable when no cold reference exists.
  The thaw-capable writer verifies referenced bytes and removes the local
  reference before amendment, preserving the old remote object for older snapshots.
  A month thawed inside the delay stays inline until eligible, then externalizes
  with its new hash. Already-cold months remain cold inside the delay. The
  current/future-month clock-rollback guard still uses the true current month.
  In the older reader-only release, writes to referenced months
  fail retryably with `HOSTED_COLD_HISTORY_UNAVAILABLE`, remain queued beyond the
  retry ceiling, and acknowledge no unpublished payload IDs. Each cold deferral
  refreshes the existing five-attempt ordinary transport allowance, just like
  retained validation failures; warm restart and hosted wake handoff preserve
  its remaining budget. Subsequent ordinary failures consume that allowance;
  permanent failures and account-authority changes keep their existing handling.
  Ship retry-aware
  reader/preserver support fully
  before the separate producer commit. Once sparse checkpoints exist, rollback
  may reach that retry-aware reader commit, where writes wait for thaw support to
  return. Never use earlier non-retryable readers or the catalogue-dropping parser.
  The 10-day delay adds no schema, rollout ordering requirement, or rollback floor:
  deploy the runner within those existing compatibility floors. A compatible older
  runner simply externalizes sooner; mixed versions retain the same inline bytes
  and cold-reference format. Full exports and history readers remain complete.
  Reclaiming superseded remote objects is separate work.
- Event-ledger and integration-ingest compaction share the abortable hosted
  idle-shutdown lane's existing 30-second archive budget. Core validates lossless
  Brotli before removing the source; gzip remains readable. Integration months
  become eligible 16 days after they close and current event shards stay plain. A
  foreground wake aborts the pass; ordinary archive failures leave the source
  intact and do not block checkpointing. Remaining old representations are the
  worklist. Readers and amendment planning repair only encountered, independently
  validated identical duplicate representations under the canonical lock; startup
  performs no archive sweep. Conflicts fail closed. See the
  [vault layout contract](../docs/contracts/01-vault-layout.md) for archive rules.
- Closed event-ledger months retain the reader-first gzip rollback floor. Core and query resolve one bounded plain-or-gzip representation through the logical `.jsonl` path, reject ambiguous pairs, and preserve decompressed base receipts across local writes, hosted receipt replay, retry, and rollback. Event append operations and receipts remain representation-neutral; the canonical write owner selects plain versus gzip from the logical path while holding the existing write lock. Backdated writes atomically replace and verify the archive; the current UTC month remains plain. The deployed reader-compatible core/query/CLI/runner release must drain before hosted idle maintenance creates its first event archive. Once any event `.jsonl.gz` exists, that reader-compatible release is the rollback floor; use a forward fix or losslessly restore plain JSONL with a compatible binary before downgrading.
- Ordinary group automations reuse canonical cron occurrence state for both conversation and optional group-email effects. Current-chat output finishes through the ordinary conversation outbox and route retry policy. Every hosted scheduled Telegram occurrence resolves its exact destination and direct/group audience through the existing Web route assertion before tools or model work, including saved routes without directness. It persists that route authority with the outbox intent and rechecks it before delivery-provider entry. Missing route or audience authority remains retryable; a locally mismatched target fails stale, while live ownership revocation fails permanently without sending. When a turn uses `send_email`, the accepted generic group-email parent enters the same canonical pending-delivery field used by ordinary queued notifications, even when later turn work fails. A restart before that cron write derives the parent from its automation-id and occurrence-scoped outbox key before admitting the provider. Web marks the parent sent only after live authorization revalidation and durable recipient fanout planning; the existing cron reconciler then settles the occurrence without another model turn, while recipient intents keep the generic outbox retry policy. An automation that never calls the email effect has no email settlement expectation. No newsletter recognition, injected contract, migration queue, repair state, or second scheduler exists.
- Direct and authenticated group input share one active-turn lifecycle. Initial and live exact-successor input is capped at 50 messages cumulatively. Direct turns close admission at the first completed response. An ordinary interactive Linq/iMessage or Telegram group auto-reply instead pauses steering into provider request 0 and keeps admission open for one four-second in-memory draft window. A genuinely quiet window closes atomically. Input accepted during the window selects provider request 1 in the same thread; input already live-steered and committed during request 0 also selects request 1 and keeps admission open through its first completed response. Request 1 is final; rejected steering, overflow, and input after that cutoff remain durable and pending for the next ordinary turn. Only the selected group turn crosses `commit-started`: provisional response segments, reactions superseded by final text, provisional no-reply evidence, and canonical user-transcript appends stay absent before that boundary. Source events and the accepted-input journal are the sole recovery authority before that boundary; after selection, the runtime materializes the initial and accepted input transcript references exactly once. Failure of request 1 therefore leaves the source inputs retryable without transcript duplication and never delivers request 0. Telegram speaker labels ride the already-durable wake, while Linq labels are an optional fail-soft read after ingress; only that display-name action receives a one-second soft deadline bounded by the configured control timeout, and lookup failure, timeout, or rollout skew must fall back unnamed without blocking or acknowledging conversation work.
- Reviewed Assistant Ask completions enter the existing foreground-causal,
  output-only continuation immediately; they do not wait for the routine idle
  checkpoint or a second wake. The caller Murph may compose from room context,
  but the resulting outbox intent still carries the completion id and expiry.
  Fresh foreground input may preempt before that intent is queued. Once the
  exact intent is durable, the short transcript/session finalization ignores a
  new foreground yield and rechecks only the completion's remaining authority;
  the ordinary outbox is then the sole retry owner. This prevents a replay from
  finding an abandoned deduplicated intent and consuming the mailbox item
  without dispatch.
  Linq and Telegram revalidate the exact completion and disclosure authority
  inside their existing Web-owned messaging-provider-entry checks. If the
  authority expires or changes after queueing, the outbox first persists the
  fixed text-only fallback and retries that same intent. Route validity alone
  cannot admit a reviewed completion.
- A usage-credit purchase persists one reconstructible `created` purchase before
  Stripe I/O; that row and the single purchase-status lifecycle are the durable
  ambiguity fence. While the purchase is unfulfilled and its provider-final
  `grantSlotReleasedAt` marker is null, it also reserves one future grant slot.
  Local expiry or ambiguous failure does not release that reservation. Exact
  expired-and-unpaid Checkout evidence may release from webhook, explicit
  retrieve/expire, binding, or account-deletion finalization; a verified
  delayed-payment failure on a complete unpaid Session releases from its
  webhook; an exact canceled saved-card PaymentIntent may release from its
  explicit terminal owner. A saved-card release fallback, recoverable provider
  state, and ordinary local expiry remain reserved until the minute Stripe
  cron, an hour after the frozen expiry, runs the account-deletion absence
  proof on a reference-free row and releases it when Stripe holds no Session.
  Account deletion runs that proof before detaching a payer, so payer deletion
  never leaves a payerless row holding a slot. The migration backfill marks only
  rows whose durable references plus terminal reconciliation prove those same
  provider-final cases, excludes automatic-refill ordinals from reference-free
  proof, and leaves every other historical null-marker row conservatively
  reserved. Every create retry during the first 30 minutes uses the same
  purchase-derived Stripe idempotency key, leaving at least 60 minutes on the
  frozen Session expiry. An ambiguous response must not mint a replacement
  purchase or create a second payable Session. The member may begin another
  purchase only after the existing one is terminal.
- The beneficiary row lock is the sole serialization point for usage-credit
  grants, purchase reservations, debits, projection adjustments, and relevant
  checkout/refill admission. A beneficiary may have at most 32 occupied grant
  slots: positive active grant projections plus unfulfilled purchases whose
  release marker is null. Every capacity inspection reads at most 33 combined
  rows through the partial active-grant and unfulfilled-reservation indexes,
  and the 33rd is a fail-closed invariant violation. Personal, Family,
  and group Checkout purchases, automatic sponsorship refills, explicit
  recovery reacquisition, and unreserved referral grants share this contract
  under beneficiary-before-distinct-payer lock order. Exact replay does not
  reserve twice. Ordinary automatic refill admission returns no refill at
  capacity; overflow fails as an invariant. Recovery reacquires capacity before
  clearing a prior release, and fulfillment at 32 may only replace the exact
  purchase reservation with its active grant.
- Refund and dispute adjustment convergence performs one final shared capacity
  read after its negative and positive passes. If restoration would leave more
  than 32 active grant projections, the whole transition rolls back before the
  Stripe receipt binds and remains retryable; no transient intermediate pass is
  accepted as the final contract.
- A genuinely new personal, Family, or group checkout at capacity returns the
  structured `HOSTED_USAGE_CREDIT_CAPACITY_CONFLICT` 409. Exact request-key and
  matching active-purchase replay resolve first, while true eligibility failures
  remain 403. Group checkout performs its first serialized capacity admission
  before Customer preparation and revalidates afterward so an already-full
  beneficiary does not create provider state.
- Current-policy personal, Family, and group funding may create one unconfirmed
  saved-card PaymentIntent with a purchase-derived idempotency key, omitting
  `setup_future_usage` for the already-saved card so confirmation can use
  `off_session: true`. Checkout retains its card-saving setup. Frozen v2
  purchases retain the legacy selection behavior for groups only, frozen v3
  purchases retain it for all targets, and v1 remains Checkout-only. Current
  policy binds personal and Family selection to the exact Murph billing
  Subscription whose Customer matches the frozen purchase, using its attached
  explicit default or its inherited attached Customer default. Missing, stale,
  terminal, customer-mismatched, unattached, or legacy Source-only
  exact-subscription state remains in Checkout, and unrelated Subscriptions
  never participate. Group funding has no required billing Subscription and
  may use the attached Customer default or the only attached method only when
  no legacy Customer default Source exists; multiple non-default methods remain
  in Checkout.
  `allow_redisplay` affects Checkout presentation rather than direct
  chargeability. Current-policy Checkout exposes Stripe's explicit save choice;
  older policy requests remain byte-for-byte reconstructible.
  The producer must bind its encrypted exact reference under the payer lock
  before confirmation. For personal and Family v4 attempts, that locked bind
  also re-reads the current persisted billing Customer, Subscription, canonical
  billing status, suspension state, and last accepted Stripe-event time. A
  billing change, suspension, deletion, or terminal transition that wins first
  leaves the intent unbound, canceled, and never confirmed. Once bound, retries
  remain tied to that exact intent rather than retargeting after a later billing
  change. A succeeded or processing
  event for an unbound intent remains in the existing Stripe receipt retry lane
  instead of being acknowledged without a grant.
  Confirmation and cancellation use separate stable keys. An ambiguous
  confirmation keeps the purchase `payment_pending`; exact request replay
  retrieves and continues only that intent. A fresh request for the same
  target may recover a nonterminal purchase only when its offer matches the
  frozen offer. A different amount receives only the frozen purchase's status
  and cancellation capability. After any unparsed selection response, the
  browser may reuse that request key only through the same endpoint's
  recovery-only mode. Under the payer lock, that mode can continue an exact-key
  purchase or the current matching nonterminal purchase, but it cannot create a
  purchase. When neither exists, it returns a miss before Stripe I/O and clears
  the visible selection to an unselected picker while retaining the unresolved
  request key in payer-and-target-scoped browser session storage. Web derives
  the payer scope from the authenticated server session, stores and verifies
  that key before the first create-capable request, hydrates it before enabling
  a remounted picker, and keeps it through timeout, dismissal, reload, account
  switching, and recovery miss. The next explicit Add action by that payer
  reuses that key in normal create-capable mode. Another payer in the same tab
  receives an independent slot and cannot read or clear it. The payer lock and
  request-key uniqueness then serialize the key with any delayed original
  request: one purchase wins, and a changed offer receives only that winning
  purchase's status/cancel-only projection. Only a durable purchase response
  that proves the submitted selection key matched for that payer clears the
  stored key; mounting an active or return projection, retrying a projected
  purchase, or recovering another request cannot release it.
  A group purchase that can still start or continue payment also requires the
  submitted sponsorship digest to match the frozen draft. Once that exact-key
  purchase is terminal, a remounted or changed draft cannot alter it and must
  not turn durable recovery into a permanent 409 loop: Web returns the frozen
  nonpayable purchase, marks the sponsorship selection conflict, and
  acknowledges the key match. An effectively expired `created` purchase is
  closed through the existing expiry owner before that projection.
  Unavailable storage fails closed before request entry; the winning purchase
  remains the only payable path.
  Authentication or card failure
  may fall back to Checkout only after the exact intent is verified canceled
  and its binding is cleared under the same reconciliation fence. Direct
  PaymentIntent events reuse the existing Stripe receipt and financial
  reconciliation owner rather than adding a retry queue.
- Capped group sponsorship extends that same reliability owner rather than
  adding a subscription, scheduler, queue, or balance. Low-capacity settlement
  admits at most one deterministic $5 purchase while the beneficiary row is
  locked. Its id is derived from authorization, anchored period, and ordinal;
  fulfilled plus nonterminal purchases consume cap headroom. The existing
  minute Stripe sweep performs post-commit provider work, and the verified
  Stripe-event receipt remains the only grant and continuation authority. The
  beneficiary-locked admission is the linearization point for need and cap
  headroom; its deterministic purchase is the durable exact-$5 reservation.
  The sweep rechecks authorization, period, cap, purchase identity, and runtime
  access without holding a database transaction across provider I/O or
  reinterpreting need after admission. Unused granted credit carries forward.
  Safe no-card or authentication-required outcomes terminalize the exact
  purchase, move the authorization to `recovery_required`, and stop later
  admissions without delaying the ordinary reply. Payer recovery reuses that
  failed purchase only if its exact $5 still fits under the current cap; a cap
  reduced to fulfilled spend leaves the failure immutable and reactivates
  without provider work. Provider ambiguity retains the same purchase for
  bounded retry/reconciliation. Lazy month rollover never expires ledger
  credit, never clears recovery, and applies a deferred cap decrease only at
  the next anchored boundary. Activation owns the sole public sponsorship
  moment; refill fulfillment is silent and sends no near-cap notice. Payment
  failure recovery notices remain purchase-deduped and direct-only.
  Payment authority rechecks the current payer suspension fence immediately
  before a bound automatic refill can be confirmed. Payer-owned cancellation
  remains available even when the beneficiary is inactive or the live funding
  projection is otherwise unavailable; the page exposes no retry, cap, or new
  payment capability in that management-only state.
- The Vercel predeploy migration replaces the detached-payer checks before the
  saved-card producer can serve traffic. That replacement is backward
  compatible with the old application, retains the PaymentIntent/Charge and
  ciphertext-clearing invariants, and removes only the impossible
  Checkout-Session requirement for fulfilled direct payments plus the payer
  requirement for a terminal, unbound automatic-refill failure whose exact
  sponsorship authorization and positive charge ordinal remain durable. The
  superseded
  postdeploy constraint installer stays out of the contract-migration run so a
  later workflow cannot re-tighten the schema after promotion.
- The payer-owned cancel endpoint also owns a sessionless direct
  `payment_pending` purchase. It retrieves and cancels only the exact bound
  intent, preserves succeeded or processing state for webhook settlement, and
  terminalizes only provider-proven cancellation. Cancellation is payer
  authority and remains available from Settings or another target's conflict
  state; retry and confirmation remain exact-target capabilities.
- Family usage-credit creation rechecks owner, group billing, active membership,
  and beneficiary status inside the purchase transaction. Exact request-key
  replay keeps the already-frozen purchase identity but rechecks mutable Family
  authority before releasing any payable capability; every fresh key also
  reauthorizes current state. The same server-owned capability projection runs
  again after Stripe Session creation, and on ambiguous provider recovery,
  before returning a Checkout URL or retry permission. Personal,
  hosted-group, and Family return scopes are frozen distinctly so payer-wide
  active-purchase recovery cannot confuse an owner self top-up across targets.
  Every conflicting request may expose status and cancellation only: it must
  not continue Stripe creation, return a Checkout URL, or offer retry in any
  ordered combination of personal, hosted-group, and Family targets. Settings
  and hosted-group funding suppress every new amount picker while the payer has
  an active purchase and map a different target to status/cancel-only recovery.
  The server projects a departed Family beneficiary as status/cancel-only and
  does not decrypt or serialize its Checkout URL, including when membership
  changes while a Stripe request is in flight. Stripe Checkout expiry chooses
  the frozen Family owner at its outer transaction boundary before locking a
  distinct beneficiary, then revalidates purchase ownership and reconciliation
  version under those locks. Choosing owner-first only inside a nested release
  helper cannot reorder a beneficiary lock already acquired by its caller.
  Detached-payer replay and financial events retain beneficiary ownership.
  Family admission and terminal reservation release acquire the owner member
  before a distinct beneficiary,
  matching subscription reconciliation's owner-then-roster order; the separate
  hosted-group sponsorship ledger keeps beneficiary-first ordering.
- Usage-credit fulfillment reuses the Stripe event receipt as its retry owner.
  It verifies live one-time payment state, then appends the unique grant and
  updates the beneficiary balance/version projection in one locked
  transaction. Included allowance is consumed first; credit debits serialize
  under the same beneficiary owner and crossing overage is absorbed rather than
  becoming debt. A committed grant clears the current usage block when capacity
  becomes positive and makes the normal runtime recheck a retry-owned
  post-commit obligation, so accepted blocked input remains pending and can
  resume. Duplicate Checkout, PaymentIntent, and webhook delivery must converge
  on the same purchase, grant, and recheck outcome. Provider/KMS preparation and the full
  database-plus-Temporal recheck handoff are hard-bounded below the derived
  receipt lease, and receipt completion must win its exact attempt fence; a
  timed-out or reclaimed worker remains retryable and cannot report completion.
- Purchase and referral credit share one immutable credit-entry ledger. Each
  positive entry owns one entry-keyed remaining-capacity projection. Settlement
  holds the beneficiary lock, inspects at most 33 positive grants, and rejects
  more than the reviewed maximum of 32 before mutation. One data-modifying SQL
  statement computes FIFO allocations with window sums, updates affected grant
  and purchase projections set-wise, updates the beneficiary projection once,
  and inserts every debit entry. Replay reads at most 33 debit rows and rejects
  more than 32 before its bounded validation loop. The purchase remaining field
  is only a synchronized expand-phase projection. Refund and
  dispute reconciliation requires a purchase-backed entry and cannot touch a
  referral-backed entry. Referral observation stays inside the canonical
  provider-ingress transaction without acquiring the beneficiary lock.
  Arming reserves both rolling caps under referrer plus stable-order
  beneficiary locks, counting recent rewards, nonexpired armed commitments,
  and bound commitments through a 25-hour late-evidence grace. Every arming,
  cancellation, qualification, reward-reconciliation, and celebration-queue
  transaction-client read or write is issued sequentially because Prisma
  interactive transactions own one database connection. Referral response
  projections, including personal usage status, run only on the root client
  after arm/cancel commits. Snapshot and rolling-cap database reads issue one
  root-client operation at a time, and celebration preparation invokes its
  destination, model, and preference projections sequentially. The referral
  owner therefore does not multiply connection demand by overlapping
  independent root-client work. These projections never run inside the
  lock-holding referral transaction or start a nested transaction there.
  Qualification records a pre-expiry durable fence with its evidence;
  post-commit reconciliation rechecks the frozen policy but cannot reject that
  qualified commitment because processing ran after expiry or another mission
  armed. A post-expiry event does not terminate the row during that grace, so
  pre-expiry provider evidence delivered later can still qualify; the first
  referrer-serialized expiry boundary after the grace is authoritative
  finality. The immediate ingress handoff for conversational referrals and a
  bounded Vercel-authenticated five-minute recovery pass both retry idempotent
  reward reconciliation. For stable signup-link activations, that recovery
  pass is the normal settlement owner and scans oldest first in a fixed 50-row
  batch; no immediate activation handoff exists. The source mailbox append and
  its completion fence commit atomically after reward commit. Group appends
  carry live thread authority;
  personal appends revalidate the frozen blinded source conversation and never
  drift to another preferred channel. Personal Linq appends use an explicit
  fixed target, so provider entry rejects source-route loss instead of applying
  current-home fallback. Durable mailbox reconciliation owns a missed wake, so
  stale route, append, or signal failure cannot reverse or duplicate earned
  credit. Referral production is disabled through the expand deployment and
  prior-function drain. The normal forward migration replaces the amount and
  source checks in one bounded metadata transaction, commits that unavoidable
  brief exclusive lock before validating retained rows, and enforces the new
  referral shape immediately through `NOT VALID` constraints. The post-drain
  contract migration then resynchronizes purchase projections without another
  constraint replacement. Only after both boundaries may Web enable referral
  arming, binding, and observation.
- A fulfilled group purchase may materialize one optional social effect after
  the grant commits. The purchase id owns mailbox deduplication, so Checkout,
  PaymentIntent, and webhook replay converge on one creative notification.
  Failure to activate or queue the moment keeps the Stripe receipt retryable
  but cannot roll back or duplicate the grant. An existing mailbox item is
  re-signaled rather than regenerated. The creative turn adds no reservation,
  attempt counter, or media-specific retry state: the prompt tells the model to
  make one short original song with one `generate_song` call, and a provider
  failure terminally skips this optional effect instead of regenerating it.
  Once a delivery intent commits, the ordinary outbox owns retry and
  deduplication. Running bits need no timer or cleanup job: Web reads
  only fulfilled rows whose `expiresAt` is still in the future, and the
  Assistant rechecks expiry before prompt construction.
- Group payment recovery compares and resubmits the effective authorized
  sponsor draft. Its digest never represents customization that authorization
  discarded. An unreadable encrypted draft fails closed before the UI can offer
  a retry, while an intentionally empty draft remains visible and replayable.
- Matching usage-credit refund or dispute events must never fall through to the
  subscription suspension path. Live re-fetch plus the same beneficiary lock
  must append replay-safe, capped signed `refund_adjustment` or
  `dispute_adjustment` entries as live financial exposure moves. Negative
  entries revoke unused credit and positive entries restore only credit that
  was previously revoked. A failure keeps the Stripe receipt retryable; it does
  not silently complete the event.
- Subscription refund and dispute reversals keep event freshness, the billing
  cursor, unpaid status, and suspension in the same locked billing owner.
  Subscription, latest-invoice, and invoice-payment evidence is prepared before
  that owner lock. The transaction re-resolves the reversal owner and checks
  that the prepared Subscription is still the member's current durable
  identity before applying only the database transition; it never waits on a
  Stripe request.
  Exact replay may repeat that atomic transition, but an already-suspended
  snapshot cannot substitute for event freshness: a distinct newer reversal
  must advance the cursor so an older restore cannot reactivate the member.
  Only a suspension whose unpaid state and cursor timestamp still match may be
  advanced or restored; any other suspension remains the account-deletion
  fence.
- Read-only Labs discovery has no automatic provider retry, background refresh, or stale cache fallback. Web applies explicit time, response-byte, result-count, and location-fanout bounds and propagates caller cancellation. A Junction timeout, rate limit, or server failure is `temporarily_unavailable`; it must not be collapsed into an empty catalog or `not_served`. Only a clean provider response that reports no ZIP coverage is `not_served`.
- Labs capability rollout is additive and fail-closed. Deploy Web's signed callback and provider configuration before Cloudflare/runtime registration; a missing or incompatible route surfaces as unavailable rather than falling back to a copied catalog. Roll back the runtime capability before removing the Web route. Because the feature has no DB, cache, queue, or retry owner, recovery is a later member-initiated live request.
- Definite assistant outbox delivery failures may run at most 48 persisted dispatch attempts. A definite failure on attempt 48 terminalizes as `ASSISTANT_DELIVERY_RETRY_EXHAUSTED`, and no 49th provider call begins; generic group-email parent and recipient intents use that same terminal lifecycle and never reset the budget with a new token. A delivery that may already have succeeded is not exhausted as an ordinary failure: hosted non-idempotent confirmation remains parked without an automatic wake, while replay-safe delivery checks persisted or provider reconciliation evidence before terminalization.
- A canonical pending or retryable signup welcome is obsolete once durable auto-reply provenance proves a newer accepted reply for the same recipient route. Within one member vault, any accepted direct-email auto-reply also makes a direct-email welcome obsolete regardless of creation order or provider-thread encoding, because a recovered first-contact message must not arrive after the conversation has begun. Group email remains route-specific. Hosted collection must abandon that welcome before provider dispatch; a `sending` welcome remains under the normal delivery-confirmation contract rather than being hidden mid-flight.
- Accepted canonical Linq signup welcomes require a completed delivery-outcome callback even when they answer no conversation mailbox item. Web records acceptance and materializes the provider's direct chat in one transaction under existing route ownership locks; callback failure is a may-have-succeeded delivery, and replay relies on the canonical provider idempotency key instead of issuing an ordinary duplicate send.
- Assistant Ask uses `assistant.ask.requested` and
  `assistant.ask.completed` in the existing encrypted mailbox as its only
  durable queue and operation state. Stable request and completion identities
  make exact replay idempotent and keep the first committed answer. Retries stay
  pinned to the original target and membership generation; expiry is the
  existing ten-minute mailbox deadline, with no second lease, timer, status
  row, or delivery ledger.
- Joined-group roster discovery is live, bounded read work inside the existing
  paged membership read. It uses one set-based membership and route read, at
  most four concurrent provider summaries, one absolute deadline, and drains
  every started provider call. An incomplete or malformed roster, missing
  route, unsupported provider, or provider failure marks only that membership's
  roster unavailable; optional Contacts failure falls back to masked hints.
  Provider and KMS work remains outside transactions. Ask and handoff admission
  accept only an exact opaque membership id from that inventory. Their final
  transaction rechecks the requester's active membership generation, expected
  runtime, and exact route, while exact replay stays pinned to that membership
  id. No matcher state, digest, new mailbox shape, retry owner, or cache exists.
- Cloudflare may exact-replay one Assistant Ask control request within the
  original request deadline after a replay-safe transport ambiguity or HTTP
  `5xx`. This applies only to group `ask`, `ask_member`, the canonical
  `ask_current_sender`, and the dedicated `prepare` / `complete` control
  requests, whose stable identities make identical replay idempotent. New
  current-sender callers use one strict JSON-body protocol marker; the URL has
  no duplicate marker. Old Web rejects that unknown field, while new Web strips
  it before canonical parsing. New Web rejects deployed unmarked old
  `ask_current_sender` calls because those runtimes cannot prove the mandatory
  pre-read room notice; the optional group consultation fails closed until the
  runtime is recycled. Unmarked old `message_current_sender` calls may still
  drain through exact-source private admission. The undeployed dual URL marker
  and destination dialect are rejected. Caller cancellation, exhausted
  deadlines, authority failures, and other `4xx` responses do not replay.
- Cloudflare also exact-replays one game-recap group-tool request (`write_recap`,
  and `read_game` with a `game_recap` origin: material, transcript, reference,
  upload, recover) under the same deadline and failure rule. Each is safe to
  send twice: the save and the fallback first return an already-sealed recap,
  and an upload reuses its content-addressed key. This is the recap's only
  transport retry; Web's save path and the tool handlers add none.
- Request boundaries can translate neutral `ContractValidationError` failures through
  `parseInput` into `RequestInputError`. Web, Worker and container request-decode
  mappers recognize that explicit rejection as 400 using their existing envelopes.
  Stage 1 of the explicit-request-rejection plan retains native error inference
  and the neutral error's temporary `TypeError` base; Web marks native-inferred
  invalid requests with `nativeErrorInference: true` in its existing warning.
  Parser bugs pass through unchanged, and retry policy stays with each owner.
- Bounded Web, Worker and container request readers throw `RequestBodyTooLargeError`
  from `@murphai/hosted-execution/request-input` at the byte-limit branch.
  Size adapters recognize that class, never a message prefix or an arbitrary
  `RangeError`, and retain each endpoint's status, envelope and headers.
  Body-prohibited endpoints keep their existing 400 contracts. The signal's
  temporary `RangeError` base preserves unmigrated native 400 inference until
  stage 6 of the explicit-request-rejection plan removes that compatibility.
- Hosted Web JSON routes answer a failed outbound fetch (Node's `TypeError`
  whose message is exactly `fetch failed`) with a retryable `503
  UPSTREAM_UNAVAILABLE`, never `400 INVALID_REQUEST`, so a caller's existing
  `5xx` replay rule applies to a network failure behind the route.
- Assistant Ask request and completion appends first signal the existing Temporal
  workflow, then may issue the shared payloadless, no-retry direct
  `ensure-processing` latency hint. Temporal acceptance failure starts no direct
  wake. A dirty runtime admits the exact joined-group request and every
  accepted-input completion through the pre-checkpoint-safe system prefix;
  consented-member requests remain checkpoint-gated. Completion ordering uses
  the existing pending-input occurrence proof, and incomplete or invalid index
  evidence rejects the shortcut without repairing state.
- Hosted R2 reads, writes, direct-upload presigns, cold restores, and lifecycle
  application use one canonical production bucket in ENAM. Account deletion
  clears and re-lists that bucket before Durable Object state is removed; any
  failure retains retry ownership. Deploy preflight requires the canonical
  runtime and preview buckets to be ENAM Standard. Runtime code has no fallback
  bucket, migration phase, or storage-specific admission gate; ordinary retry
  and mailbox durability remain the failure boundary. A rejected direct
  snapshot upload may add only the bounded, redacted R2 XML error code, message,
  and request id to the existing `checkpoint.snapshot_failed` error cause; the
  raw body, resource path, object key, and presigned request material remain
  excluded.
- Each cold-restore snapshot GET emits one metadata-only
  `Hosted workspace snapshot response headers settled.` event on success or
  failure. Passive Node/Undici hooks separate DNS lookup, TCP connect, TLS
  handshake, request dispatch, response-header wait, and fetch-resolution delay;
  missing observations remain null or absent after log sanitization. The last
  observed stage and bounded fetch failure metadata distinguish interrupted
  connection setup from a response wait.
  Request/connection counts expose redirects or additional connection activity.
  `socketPreviouslyWritten` records prior socket writes; it is not proof of TLS
  session reuse. Hooks observe only that fetch context and its request identities,
  detach at settlement, and neither replace transport nor add retries or calls.
  Process CPU and event-loop active/idle deltas cover the header-wait interval and
  include concurrent process work. Response wait includes network transit and
  storage service work; it is not a server-only duration. Header and body events
  share the restore attempt ordinal plus bounded `cfRay` and `r2RequestId` when
  supplied. Signed URLs, object keys, addresses, arbitrary headers, error prose,
  and payloads are excluded. Existing body read/consumer timings remain separate.
- One-time current-sender Assistant Ask has one origin-level request, one Web
  admission owner, one mailbox lifecycle, one deterministic origin identity,
  ten-minute expiry, isolated personal read, existing fresh allow/deny reviewer,
  one canonical group completion/fallback identity, and one separate private
  delivery identity. The model action accepts only an opaque accepted-message
  ref from the current group turn, allowing independent requests in one batch
  while granting no sender or route authority. The conversational model infers
  group, private, or genuine audience ambiguity for that exact ref. Web reloads
  the exact wake, preserves native-reply evidence, resolves its author, binds
  the corresponding result destination, and requires the same source's trusted
  group notice or current same-channel private route before admission.
- Ambiguity persists one ten-minute group/sender pointer to the original exact
  input/session and causal sequence, without copied question text. Creation is
  serialized and causally monotonic: older work cannot replace newer work, and
  exact replay cannot reopen a resolved pointer. Continuation accepts only a
  later exact input from the same sender. Claim and ordinary admission share one
  database-only transaction, so unavailable admission rolls the claim back.
  Within one assistant invocation, the existing stateful dynamic-tool chain
  runs current-sender clarification and continuation transitions in provider
  request order; a later continuation cannot start before an earlier
  clarification settles, while independent new exact-ref requests remain
  concurrent.
- At accepted App Server request intake, strict parsing precedes one turn-local
  decision claim per exact accepted ref in App Server request arrival order.
  The claim happens before dynamic-tool lane selection or the pre-tool hook, so
  a later immediate `new` request cannot overtake an earlier serialized
  clarification or continuation. Contradictory clarification, group, private,
  new, or continuation choices for that ref fail before notice, Web admission,
  or clarification persistence. Exact repeated group decisions share one
  in-flight notice promise. The claim remains after notice failure or
  uncertainty, so a same-turn retry cannot switch to private delivery;
  different exact refs stay concurrent. This is bounded invocation memory, not
  another durable owner. Web's canonical exact-source request identity remains
  the replay fence across invocations and restarts.
- Admission persists one `current_sender_personal` read target and a separate
  result destination. `origin_context` selects the existing group completion;
  `requester_direct` also pins the admitted Linq or Telegram channel. The
  matching permission digest remains fixed disclosure policy. Private admission
  first resolves a current same-channel direct route. Prepare and completion
  re-read the source, target, and result destination under the existing request
  locks. The personal runtime and reviewer cannot change the destination; the
  reviewer returns only allow or deny. Exact request replay returns the same
  mailbox item, a replay that switches destination conflicts, and exactly one
  alias may exist for an origin.
- Group completion persists as `assistant.ask.completed` for the originating
  group. If a valid answered `origin_context` completion is already persisted
  when the current sender loses personal runtime access, provider-entry
  authority returns the existing fixed-fallback signal so the outbox sends the
  non-disclosing terminal instead of becoming permanently stranded. Malformed
  envelopes and destination mismatches remain terminal authority failures.
  Private completion persists as one deterministic queue-only
  `assistant.notification.requested` for the source sender: exact text,
  same-channel current `direct-member` route, no external group-route authority,
  and the original request expiry. Its separate identity cannot block the
  canonical group fallback. If the direct route is lost before completion or
  at provider entry, or the request expires before prepare, Web discards the
  private answer and atomically persists a fresh fixed `cannot_answer` group
  completion instead. Completion replay recognizes that fallback as the one
  authorized terminal experience before considering a subsequently recovered
  direct route. A lost fallback-authority response therefore replays the same
  fallback and cannot later release the private effect. If a private completion
  committed before a lost detached-control response, expired control replay
  re-hands that deterministic private item instead of independently appending a
  group terminal; provider-entry authority remains the sole owner that may
  convert it to the fallback. The detached runtime
  removes work only after a valid persisted completion or an explicit
  `already_completed` response; a terminal/unavailable response with no valid
  completion requeues until expiry rather than consuming accepted work.
- Legacy wire and mailbox compatibility is bounded. Web accepts deployed older
  unmarked action shapes only at the transport edge and reapplies exact-source
  admission. The undeployed dual URL marker, destination dialect, and
  intermediate request-id alias are rejected. Existing former request ids and `group_sender` /
  `group_sender_private` targets drain only when their stored shape is valid and
  the reloaded source independently agrees on sender and legacy destination.
  Completion
  locks every alias and accepts at most one completion alias. After
  all old runners are recycled, wait the ten-minute request TTL plus the
  one-minute detached-queue retry margin (eleven minutes total), then remove the
  old action parsing, former request-id readers, and neutral-permission drain
  branch together.
- Deploy in authority order: shared contracts and Web first, then the personal
  runtime/assistant-engine bundle, then Cloudflare and the exact-ref model
  catalog. The new body marker fails closed against old Web. Roll back the model
  catalog and Cloudflare first; retain new Web and runtime compatibility through
  the eleven-minute drain window. Post-deploy proof must cover canonical marked
  admission, an old unmarked request, fixed group and private completion, route
  loss fallback, replay, and concurrent origin/completion locking.
- The same dirty-runtime prefix admits only three server-identified,
  replay-safe external-completion notification families:
  `assistant.notification.requested:phone-call-result:*` and
  `assistant.notification.requested:usage-referral-reward:*`, plus exact private
  Assistant Ask completions under legacy `aask_done_*` or current
  `aask_private_*`. Their stable mailbox identity
  lets them interrupt the idle floor; the foreground-causal selector rechecks
  those exact dedupe-key families and carries only the just-created causal
  outbox intent into the existing write-ahead provider drain. Private Assistant
  Ask completion still repeats its Web-owned text, member, expiry, and direct
  route authority before every provider attempt. The exact generation-scoped
  phone-call result may enter that drain on Telegram only after its stable
  current intent is persisted through the existing `outbox_sending` durability
  barrier. Generic non-idempotent transport work remains excluded from the hot
  pass, and generic notifications or unrelated pending outbox work cannot
  hitchhike. Fresh conversation input retains priority.
  A finished reply has one route: its effects drain inline before the phase
  returns, and only `publishBeforeDispatch` effects wait for publication. Once a
  provider has accepted a send, one boundary keeps the accepted outcome: a later
  cleanup, staging or wake-projection failure logs
  `assistant_after_checkpoint_failed` and leaves a prompt recovery wake.
  Member-visible replies never wait on publication (owner rule, 2026-11-11). A
  Linq reply boundary carrying a parked file-approval cycle, a follow-up request
  or a direct nutrition invitation sends every bubble first, idempotent or not.
  Before that send-first drain, the existing durable-effect deadline requests
  immediate workspace publication; rejection or later drain failure preserves
  the request. Accepted risk, by crash point, when no snapshot holds the fresh
  turn: before Web commits Linq acceptance, the input replays and a
  non-idempotent bubble can send again under a new intent; after acceptance
  consumes the input, nothing replays, so the parked approval file (an approval
  link with nothing behind it), the follow-up's source evidence (its automation
  then skips), the nutrition invitation's settlement, and any later unsent
  bubbles in that reply can be lost. Once a snapshot holds the outbox state,
  existing claim recovery, receipt repair and settlement retry apply. Exposure
  runs from acceptance to successful publication, including the rest of the
  drain and any scheduling wait before the snapshot starts, so it can exceed
  snapshot build time. A completed graceful-shutdown checkpoint closes it on
  normal deploys. Immediate
  publication reduces the normal exposure from the idle window of up to ten
  minutes to publication time, roughly seven to twelve seconds; it does not
  guarantee completion within that time. Non-idempotent retries, durable-pending
  claims and Telegram vault files keep publish-first. Already-published sending
  and confirmation-pending records recover under their original identities.
  A crash after publication but before
  non-idempotent provider entry can still leave an ambiguous unsent effect.
  Fresh Telegram and email first sends stay outside this fence by owner
  decision and can still repeat through input replay.
  Referral recovery also selects each lane containing a live pending celebration
  and re-signals only its first live item above the canonical lane-consumption
  cursor. The shared live-row predicates naturally skip retention-old or expired
  prefixes, and the selected item may be an earlier non-referral predecessor.
  This preserves ordered recovery after lost post-commit signals while
  Temporal's existing no-progress backoff coalesces repeated recovery passes,
  without another queue or state machine. Web must not rewrite an encrypted
  payload after the runtime may have imported it and advanced its watermark. For
  the exact authority-less direct-Linq
  usage-referral shape, the local system-mailbox owner reasserts the frozen
  member/channel/direct target before model work, adds proof only in memory on
  success, terminally records a definitive stale route without sending, and
  leaves unavailable or retryable authority-owner failures on the ordinary
  same-item retry path. This recovery never falls back, appends, or rewinds.
- Direct phone-call result recovery is intentionally Telegram-only. The
  `HostedPhoneCall` row is the sole durable delivery owner: it records a
  generation-scoped `pending`, `queued`, `sending`, `delivered`, or `ambiguous`
  disposition. Mailbox, outbox, journal, and Temporal rows remain
  transport and wake machinery; their existence or retention expiry never
  proves result delivery. Web atomically advances `pending` to a new queued
  generation with its mailbox append. The write-fenced runtime reports provider
  entry through the signed Web control plane. After provider entry, the existing
  outbox intent retains the provider receipt or terminal failure as transport
  evidence and stays retryable until Web acknowledges the matching terminal
  callback. A later runtime pass replays only that idempotent callback from the
  persisted evidence; it never re-enters the Telegram provider. The outbox marks
  a provider receipt on the in-memory dispatch owner before its first
  post-provider checkpoint, so a failed checkpoint fallback cannot discard the
  receipt or callback obligation. Each failed callback advances the existing
  bounded outbox retry timestamp from the time that failure is persisted, not
  from an upstream dispatch-start snapshot; it does not immediately spin or
  resend.
  The intent becomes ordinarily terminal and nonselectable only after Web
  acknowledges the call-row transition and its next-obligation re-arm. If the
  process is lost while the non-idempotent Telegram intent is still `sending`,
  stale recovery makes the same no-resend decision, persists an ambiguous callback outcome on
  the existing intent, and waits for Web acknowledgement before terminalizing
  the outbox. The call row supplies the stronger generation fact: queued
  ambiguity returns to `pending`, while sending ambiguity is terminal. A
  definitive failure returns either queued or sending to `pending` because the
  signed runtime outcome proves that no Telegram provider effect occurred. This
  includes route/configuration failures, definitive provider rejections, and
  exact transport retry exhaustion.
  A `sending` commit admits dispatch but can lose its response before the
  runtime enters Telegram; the retry ceiling itself is cumulative evidence of
  no-effect attempts because a may-have-succeeded request takes the separate
  terminal ambiguity path before exhaustion. Replay of the exhausted terminal
  callback repeats only the bounded recovery re-arm. Only the separate
  `failed_ambiguous` outcome terminalizes without resend; provider success from
  queued remains invalid.
  Callback-loss recovery treats a stored result and terminal Retell usage as
  sibling obligations in the same reconciliation pass. After the exact row and
  provider-authority reconciliation, those two branches start together and one
  bounded `allSettled` drain waits for both, so either branch can make progress
  without consuming the other's deadline and an abort never leaves started work
  detached. This bounds each pass to two concurrent obligation branches. A
  ready stored result is finalized even while usage lookup or ledger persistence
  remains pending, and the workflow completes only after every applicable
  obligation settles. Stored-result finalization runs inside the existing
  request-scoped domain-root unwrap cache: it prepares the mailbox root before
  opening the append transaction, and the legacy mailbox append reuses that
  cached key instead of calling KMS or another provider while database locks and
  a pooled connection are held. A root-preparation failure opens no transaction.
  When Retell reports a terminal transfer and no stored
  result exists, its transfer-specific finalizer is synthesized inside the
  usage branch and runs independently of usage persistence. An existing stored
  result remains authoritative and suppresses that synthesis. The existing
  encrypted result owns one bounded optional
  `transfer_follow_up_required` completion policy, so a crash after result
  persistence but before mailbox append cannot turn that obligation into a
  generic or skippable result. Legacy absence retains ordinary result semantics.
  Authoritative analysis always commits to that call row before Web attempts
  the deterministic per-call hook. The hook is a bounded, best-effort latency
  hint and its rejection cannot reject or roll back accepted analysis. After an
  active 120-attempt, 30-second retry window exhausts, the same pre-armed
  per-call Workflow races its hook with a 30-minute durable recheck. If the row
  remains unresolved, later rechecks run at most once per 24 hours for that
  exact call. Each timer runs one non-retrying canonical recovery pass rather
  than another active window: one exact initial call-row read, at most one
  terminal-usage lookup and ready-usage transaction, and at most one stored-
  result finalization with its bounded decrypt and mailbox work. A failed first
  pass retains the 30-minute cadence until the row is successfully classified,
  while a new hook can re-enter a bounded active window immediately. This
  preserves late ordinary and transfer analysis, route and mailbox recovery,
  and later provider-usage readiness without relying on Retell webhook retries,
  adding another Workflow, or promoting a mailbox, queue, scheduler, lease, or
  signal into the durable owner.
  At the first provider fetch, the runtime
  gives Web the exact queued Telegram authority; Web revalidates that authority
  and compare-and-sets the same generation from `queued` to `sending` in the
  callback operation. A lost callback response sends nothing on that attempt,
  and retry revalidates the route before continuing the same generation.
  Provider acceptance completes delivery. A definitive no-effect failure
  returns either a queued or sending generation to `pending`; a
  may-have-succeeded failure remains terminally ambiguous and is never resent.
  Every committed
  exact-route bind and each terminal callback re-arms at most one oldest member-local
  nonterminal call, so there is no second queue or fanout scheduler. Every
  recovery-hint attempt uses the existing five-second reconciliation-signal
  bound. Browser authentication and settings treat a failed or timed-out hint
  as best-effort after their route mutation commits, so they cannot turn a
  durable success into a user-visible failure. Exact webhook and terminal-
  callback replay owners may propagate that bounded failure because their
  idempotent retry re-attempts only the same latency hint; dropping every hint
  still converges through the sole per-call Workflow timer. Tracked
  direct results are required-send and bind the exact live Telegram route into
  each generation. Route-restoration requests do not acknowledge success until
  replay-capable webhook handling has synchronously re-armed the oldest
  obligation; it first hands off its foreground wake, then returns a retryable
  error when re-arm fails so an idempotent retry repeats the lookup and start.
  Request-key replay still requires exact stored-channel
  equality, including legacy null, before provider work. Tracked and
  generationless manual direct transfers write the same bounded completion
  policy. Group calls keep null and their existing thread-container delivery
  behavior, and group normalization removes transfer authority at both
  boundaries so groups are outside this policy evolution.
  The completion-policy rollout is consumer-first. Its reader-only Web release
  accepts the optional policy but emits only the legacy shape. Before the first
  reader-plus-writer Web activates, pause all new phone-call admission and wait
  the full configured start-route lifetime so every prior request exits or
  exposes its durable call and deployment-pinned reconciliation Workflow. Keep
  analyzed-result ingress live until every result-capable provider call and
  every pre-writer Workflow settles. Then freeze that ingress, wait its full
  route lifetime, and re-prove zero provider calls, pre-writer Workflows, or
  other legacy-producer executions. Vercel Workflow runs retain their starting
  deployment, so elapsed route lifetime is not Workflow drain proof. Apply the
  additive result-channel schema and deploy the reader-plus-writer Web before
  the runner producer, then roll the runner out immediately. Resume ingress and
  admission only after compatible Web is current.
  After the first durable policy write, reader-plus-writer Web is the
  operational rollback floor even when no result channel is stored. A lower
  reader may accept existing policy-bearing ciphertext but must not produce new
  transfer results. Generation-aware Web is an additional rollback floor while
  any non-null result-channel row exists. Terminal tracked rows remain
  replay-suppression authority because old Web uses the legacy result key and
  channel-agnostic routing. A zero non-null result-channel count proves only
  generation-state compatibility and cannot prove encrypted-result
  compatibility. Emergency rollback below either floor repeats the full
  admission, provider/Workflow, and result-ingress drain; prefer a compatible
  forward deployment. A runner rollback additionally keeps the callback-capable
  runner until every nonterminal tracked call drains.
- A legacy joined-group `cannot_answer` queues the fixed, self-contained
  earlier-question failure response exactly. It must not start a private
  provider continuation that can invent an expiry, provider failure, or
  execution failure. That mailbox execution returns its newly created intent
  id to the existing foreground-causal collector, so the same pass dispatches
  the completion before newer input can overtake it.
- The inbound message-content deadline does not cancel accepted work invisibly. Before local content retirement, the pending-input owner writes the existing terminal suppression evidence for any still-nonterminal input; the next successful idle checkpoint carries that exact mailbox item id until Web stamps the row and advances only the contiguous conversation floor. An unimported expired conversation row is terminalized in place by Web as `policy_non_reply.content_expired`, with payload ciphertext cleared in the same retention statement. Content retirement and checkpoint retries are idempotent, future deadlines share the existing `inbox_media_retention` wake, interrupted bounded passes retry, and an exact preselection sweep prevents a restored overdue input from starting a reply.
- A pending input reaching the hosted background pass remains eligible until its own terminal evidence or the separate content-retention policy settles it. Neither a fifteen-minute delay nor an answered newer same-chat input settles an unanswered message. Historical suppression evidence remains terminal. Selected-input retry deadlines retain invocation-local authority in both foreground and background phases, using the existing hot-wake timer and progress guards.
- Ordinary hosted inbox video bytes are transient even when accepted work still protects their warm-container paths. Every v2 archive plan excludes video paths derived from validated canonical inbox captures, and invalid capture records fail snapshot construction closed; an explicit canonical event raw reference is the only persistence exception. The idle retention pass gives unprotected video a zero-length window while leaving image and audio windows unchanged, and its existing canonical transaction keeps tombstone append plus unlink atomic. Retention remains nonblocking for foreground replies because archive exclusion independently prevents cleanup failure from republishing the bytes. Deploy the exclusion-capable runner fleet and drain older containers before applying `20260824010000_rearm_hosted_inbox_video_retention`; that migration advances snapshot-bearing workspace CAS versions without changing checkpoint time and reuses the indexed, bounded retention dispatcher. Repeatedly invoke the existing retention cron serially during rollout until the aggregate due count reaches zero rather than waiting only for hourly cadence. The rollout remains incomplete until replacement checkpoints have drained and replaced snapshot objects enter the existing orphan-cleanup lifecycle; do not add another scheduler or persistence owner.
- Transcript rollout is two-phase because ordinary snapshot cleanup deletes settled accepted-turn journals before content retention runs. Phase one deploys the stamping-capable runner with immediate rollout, proves fleet convergence, and then re-arms every persisted snapshot once. That rearm advances the existing workspace CAS version while leaving checkpoint time unchanged: pre-rearm runtime checkpoints conflict instead of clearing the new wake, and ambiguous runtime recovery accepts progress only when both version and checkpoint time advanced. The existing hourly cron signals five snapshots per successful run, and each restored runtime scrubs every receipt-backed carrier while preserving legacy unstamped transcript entries. Before migration, compare the aggregate persisted-snapshot count and failure allowance with that capacity; if the queue cannot drain safely, stop rather than inventing a second dispatcher during the retention release. Record the convergence instant, and do not declare phase one complete until the due queue reaches zero. Phase two may begin only after 30 complete days from verified runner convergence and phase-one drain completion: a separate migration re-arms the snapshots again, and the runtime may then retire every remaining unstamped user entry without reconstructing receipt state. Do not collapse the interval, infer a receipt from projection time, or add a second receipt index.
- Assistant-generated image retirement reuses that same `inbox_media_retention` wake and hourly bounded dispatcher. Every hosted private generated-image path uses the workspace runner's existing capture-persistence boundary or fails closed; the generated-image owner materializes the shared lookup before reading it, and each successful capture write merges its exact 14-day cutoff into the same canonical receipt checkpoint, keeping the earliest cutoff even through shutdown. Deploy and prove the retention-capable runner before applying `20260805010000_rearm_generated_image_capture_retention`; the migration advances each persisted workspace CAS version without changing checkpoint time, clears the prior signal-attempt marker, and re-arms dormant snapshots once. The runtime lazily materializes the lookup and due raw artifacts, commits each image/manifest/event/lookup transition through the hosted canonical-write boundary, and lets valid captures progress when another capture is damaged. Guarded replacement receipts carry raw authority and the inspected preimage; restore materializes lazy receipt targets, treats the tombstone as idempotent, and rejects a third byte state. The rollout is incomplete until the existing due queue drains to zero; do not add another scheduler or migration-owned cursor.
  Its existing `generated_image_retention_capture_blocked` checkpoint warning
  carries the blocked and retired totals plus six fixed numeric fields prefixed
  `generatedImageRetention`: `AttachmentInvalidCaptures`, `EventInvalidCaptures`,
  `EventMissingCaptures`, `ManifestInvalidCaptures`, `PreconditionFailedCaptures`,
  and `VaultFileMissingCaptures`. Core's existing six-code VaultError guard owns
  classification; the six per-pass `blockedCaptureCounts` start at zero and stay
  ephemeral. The warning emits all six counts, which sum to the blocked total.
  These describe the caught code, not a diagnosed production cause: changed or
  unreported absent image bytes share the precondition category; `VAULT_FILE_MISSING` stays
  separate. No error objects, messages, IDs, paths, or arbitrary keys enter these
  details. Successful passes stay silent; warning frequency, abort/unknown-error
  propagation, protection, batching, canonical writes, and retention/retry timing
  are unchanged.
- A due generated-image capture whose exact attachment path is reported missing
  by the hosted materializer can complete canonical retirement without restoring
  expired bytes. Core still validates the generated-image event, manifest owner,
  path and original attachment hash. A present file must match that hash even if
  reported missing. Absent files receive a create-only raw tombstone; present
  files retain their inspected-preimage replacement guard. The existing receipt
  format replays both forms idempotently and rejects conflicting bytes. Already
  absent bytes contribute zero to retired-byte counts. Unreported loss, invalid
  metadata, protected captures and fresh captures keep their existing disposition.
- Scheduled group Assistant Ask stays inside the ordinary scheduled Codex turn:
  start the selected requests, then use ordinary shell waits and exact replay to
  poll every accepted request until it returns completed or unavailable. The
  existing ten-minute request expiry bounds the loop. The cron owner revalidates
  current automation and route authority before every Murph tool call, and Web
  revalidates disclosure authority before returning a stored result. Waiting
  does not hold a callback open, wake the runtime, start another provider turn,
  create an outbox delivery, or introduce another retry owner.
- A target runtime may run at most one `executeReadOnlyAssistantAsk` child beside
  its resident foreground turn. The child is a separate one-shot process and
  cannot write or send, so its startup, provider latency, failure, or retry must
  not block or poison the foreground process. Further asks remain pending in
  the mailbox. Before checkpoint, invocation return, shutdown, fence loss, or
   workspace replacement, the runtime interrupts the exact child, waits a
   bounded grace period, terminates only that proven-owned process if needed,
   requeues unfinished work, and proves exit before releasing the workspace.
- Manual photo import queues estimation only for an unconsumed server-owned manual capture, using the original system mailbox item and stable notification delivery identity. Canonical import and staging cleanup keep their existing checkpoint boundary. Model-free admission must leave that model-capable item pending; foreground work keeps priority. Replays do not create another meal or delivery obligation. A restored snapshot with pending manual estimation requires the compatible runtime until those items drain.
- Automatic meal-photo enrollment ordering is replay-safe through one Web-owned per-installation revision high-water mark. A schema-v2 disable persists a tombstone even when its earlier enable has not arrived; delayed or duplicate enables cannot rotate credentials or clear that tombstone, an exact disabled-revision replay succeeds without mutation, and only a higher explicit enable restores authority. Schema-v2 enable is prepared before it is active: a credential response is not upload authority until the foreground iOS app durably saves it and an exact bodyless scoped activation commits. Lost responses and delayed prepares therefore remain inactive. Activation replay is idempotent, and activation/deletion use the same member lock plus exact-token reread so deletion wins in either serialization order. Activation also locks active Family membership and group access rows before its authority read; Family billing locks its owner and active roster members in stable order before changing those rows, so sponsor removal or group access loss either commits first and makes activation fail or waits behind a valid activation without a member-to-group deadlock. Schema-v1 behavior remains immediately active only while the row is at revision zero. Each completed schema-v1 identity or scoped revocation advances the same row's ID as a generation; an older prepared enrollment fails without a crypto retry, while a later foreground request can explicitly re-enroll. Automatic meal-photo uploads are replay-safe only through the capture id derived by the enrolled installation. Manual uploads use a UUID stable for the life of the in-memory selection; Web domain-separates it with the authenticated member into the same 64-character capture-id contract, so retrying a failed selection converges while another member or UUID remains independent. Manual partial failure stays phone-owned: accepted items leave memory and only failed items remain for an explicit retry. Each staging attempt must own a distinct object. Under the per-capture mailbox lock, the first accepted item chooses the canonical object for exact duplicates; later attempts delete only their own losing object. Failed or ambiguous appends must reconcile the mailbox claim before cleanup so they never delete an accepted object's bytes. Web must reject conflicting reuse, re-signal exact mailbox duplicates, lock the hosted member and active sponsorship source rows before rechecking final upload authority, and acknowledge an upload only after private object staging and canonical mailbox append both succeed. Automatic final authority rereads enrollment; manual final authority rereads the Privy binding through its narrow blind-index core projection. Both recheck active access and historical launch consent inside the same short transaction. Provider-capable mailbox root work and the exact existing dedupe wake read finish in one request-scoped cache before that transaction; a replay under a decrypt-only retained root therefore performs only local decryption after the lock. Exact database root revalidation and local encryption remain within it. Ambiguous cleanup similarly prewarms the exact claim in a fresh cache before its provider-disabled lock-and-read transaction; a race or unreadable claim retains the attempt object rather than risking deletion of accepted bytes. The direct route and any verified-email fallback are projected before staging, then their exact raw owner records are locked and compared after final authority recheck but before mailbox append; any change returns the typed route-required conflict and cleans up only the current attempt's staging object. Runtime import must check the canonical external reference before writing, verify staged length and SHA-256 before import, and delete staging only through a post-checkpoint effect; cleanup derives the user-namespaced object path without requiring encryption-context rediscovery. After failed cleanup, the R2 lifecycle rule makes staging eligible for asynchronous deletion at 31 days, one day beyond mailbox recovery retention, rather than guaranteeing deletion at that exact age. A missing control client, staged object, write fence, mailbox append, or runtime read is a visible retryable failure rather than a successful setup/upload.
- Automatic meal import is complete only after the stable 9pm managed automation exists. Capture enrollment and upload require a current active private route, including a verified email fallback, which Web includes in the private mailbox envelope. The import writes the canonical meal first, then idempotently ensures that automation from the envelope route; if the upsert fails, the mailbox item stays retryable. Direct email delivery replaces the saved address with the current verified address through the existing signed Web-control boundary before every provider call, and fails closed when Web no longer returns one. Reconciliation evaluates AI usage for runnable model work even when system lag is present, while blocked model work can still admit deterministic system-mailbox processing. System-mailbox mode must checkpoint the generic cron projection from the mutated vault before running post-checkpoint staging cleanup; a projection read failure leaves the import uncheckpointed for retry. An accepted meal capture qualifies as engagement for the existing 28-day iMessage outreach policy. Linq inactivity does not pause other channels, and engagement does not bypass AI-usage authorization. Authorized fresh conversation owns the ordinary foreground pass so a retryable system item cannot starve it. A same-workspace retry finds the existing meal, while a retry from the last checkpoint safely repeats the deterministic canonical write before ensuring the missing postcondition. The automation uses the ordinary cron planner and delivery path. `meal closeout-work` derives one bounded batch directly from canonical meals: same-occurrence removal revisions first, then the oldest retained automatic-capture photos. The photos remain the only pending-work queue, so old captures eventually drain without a cursor or another state store. If the provider fails after cleanup begins, a photo-removal revision recorded at or after the scheduled occurrence instant remains evidence only for that occurrence's retry; remaining photos and those revisions reconstruct partial work, while a later occurrence cannot resend the completed one. Photo cleanup is a canonical, idempotent meal mutation that fails closed on changed bytes, mismatched manifest ownership, ordinary meal photos, or partial writes.
- Exercise routine cards remain that same one outbox-owned immutable effect. A dedicated Telegram tool keeps each model-facing schema below the Codex compaction limit, while both card tools produce the same response-card effect. Authenticated direct and group Telegram turns may expose it; Linq/iMessage does not and keeps its existing catalog response-media path. Routine timing is model-authored presentation: shared agent guidance requires an honest comparison between the stated total and the visible work without adding another runtime truth owner. Images are optional bounded HTTPS catalog results with exact alt text and directly constructible `exercise_catalog:<returned-item-id>:<1-based-image-position>` provenance; routine cards never combine with response media. Telegram sends one `sendRichMessage` request with collapsed instructions and an optional per-exercise slideshow. Hosted rich sends enter through the same callback-owned authority, secret, fetch, and liveness checks as hosted text sends. A valid Telegram `ok: false` response proves non-acceptance: a definitive non-retryable rich rejection can use the one text fallback, while a retryable rejection stays with the existing outbox owner. A transport failure or an HTTP response without a valid Telegram success or rejection envelope is ambiguous. It becomes terminal and cannot release the non-idempotent effect for replay. The same invalid-envelope rule applies to existing Telegram `sendMessage`, `sendPhoto`, and `sendVoice` operations because all four provider effects are non-idempotent and share one outcome resolver. Every rich-card fallback must fit one 4,096-character Telegram text message before provider entry, and that fallback gets one provider attempt without starting a second retry owner. Existing outbox replay and terminal evidence remain the only retry and completion owners. During mixed-version rollout, deploy the Worker operation allowlist before the new runner can emit `sendRichMessage`. An older Worker rejection is not a Telegram envelope, so the runner terminally abandons that effect without text fallback; it must not treat policy prose as proof that Telegram rejected the request. An older runner keeps its existing text-only behavior.
- Model-authored Telegram rich-content cards use that same response-card effect and rich delivery owner. Their contract derives one deterministic text fallback from the validated HTML before provider entry and admits no separate model-authored fallback. Authenticated direct and group Telegram turns may expose the generic card and exercise card as presentation options. One shared audience predicate admits those two kinds at outbox creation, persisted intent parsing, and hosted delivery parsing; private semantic cards remain direct-only and Linq group standings keep their existing rule. Private nutrition and tracked-workout authority remains unchanged, and presentation cannot bypass their canonical reads, writes, or safety workflows. The generic card alone sets Telegram `skip_entity_detection`, so provider-created links, emails, mentions, hashtags, commands, and phone actions stay disabled without changing existing semantic-card behavior. A defensive Linq replay path uses the derived text and skips native-card capability checks. The card adds no retry loop, provider call, queue, callback, or mutable state owner. Deploy this audience expansion with `container_rollout=immediate` and require the exact new runner fingerprint before group-card authoring is converged. Before the first Telegram group presentation-card intent or effect is persisted, the preceding runner remains a safe rollback. After that write, the audience-capable runner is the forward-fix floor because the preceding strict readers reject or quarantine the non-direct card. Monitor `outbox.intent.quarantined`, strict response-card parse failures, and stale runner fingerprints. Restore a quarantined intent only after a compatible bundle is live.
- Daily nutrition response cards remain one outbox-owned immutable effect. The runtime retains the V1 parser for existing outbox and checkpoint state, while V2 adds canonical fiber plus nullable goal snapshots. Ordinary private-direct interactive turns, exact private-direct scheduled turns, and the managed meal closeout use the same attachment tool. Scheduled use requires saved instructions that explicitly request a card; occurrence authority alone is not intent. Because a card replaces the whole final response, it is eligible only when the card alone completely satisfies the current request, except for the fixed first totals-only introduction inside that same effect. New accepted input in the same live turn invalidates an earlier card-only decision. A fresh attachment may target the latest accepted-input context, while an attachment whose tool request belongs to an older context is rejected. Every card copies each total from the immediately preceding single-date canonical meal-totals read. It may copy a target only after a bounded active-goal read proves a complete result with exactly one qualifying record for that daily metric and unit; fresh saturated or multiple-match authority blocks the card; a genuinely missing bundle selects all-null totals-only, never a mixed fresh card. Before fresh V2 authoring validation, the host derives goal statuses through the shared contracts helper: missing or partial totals are `unavailable`; complete metrics use the total/target ratio bands documented in the nutrition-card product spec. Historical readers retain their existing status validation. The semantic target status is frozen presentation context for the one message, not durable goal progress and not a threshold recomputed by iOS. Linq always requests the shipping Messages extension's interactive balloon (`interactive:true`), including all-null totals-only V2; attached goal targets never select the presentation mode. Recipients without that extension, including Messages on macOS, receive a provider static layout whose generated image mirrors the compact SwiftUI balloon's default calorie-ring and one-row nutrient composition. The bitmap is rectangular so the provider owns the outer mask. The installed extension retains its native icon and interactive identity. The provider request carries Murph's App Store id, so app-absent static cards receive Messages-drawn app art in the native 36×27pt upper-left badge footprint; the bitmap leaves that footprint empty rather than painting a second mark. The static image intentionally omits the native tap-to-reveal target state and repeated direction labels; the provider's safe text recovery retains the complete status meaning outside the raster while null and unavailable goals stay neutral. Goal-aware null, incomplete, and unavailable calorie-goal states retain a neutral ring. Totals-only static fallback images have no ring or target placeholders, show estimated/logged-so-far values, date and logged meal coverage, and use the fixed introduction or coverage subcaption. Installed extensions own their native rendering of the same immutable snapshot. The value-free provider message-body fallback is only the short `Your daily nutrition.` label, keeping private nutrition values out of conversation-list, lock-screen, and notification text while avoiding Apple data detectors that can downgrade the card. Capability failure or a definitive pre-acceptance card rejection still replaces the card with the complete deterministic semantic text through the existing outbox path. The HTTPS message URL carries the immutable V1 or V2 snapshot in the existing bounded Base64URL fragment family for offline extension rendering; the queryless image path carries the same bounded presentation envelope to a stateless Vercel `ImageResponse` route for Linq rehosting. Encoding is not encryption, and neither representation may contain member identity, a canonical record reference, credential, or other authority. The route performs no database or remote read, rejects invalid input before asset reads, emits no application log or analytics event, and returns private no-store/no-index headers. Deploy the compatible iOS reader first, the Web image route second, and the runtime producer last; the Web route must remain available while any sent static image URL may still be fetched. Interactive rollout requires production-device proof because provider acceptance and delivery receipts do not prove the extension draw, provider-owned static composition, image-failure result, or VoiceOver output. After the first V2 card-bearing state or effect, the V2-capable Worker and runner are the rollback floor.
- Linq nutrition-card recipient, sender, target, and directness come only from one ephemeral Web-resolved send-time route, which the runtime reasserts unchanged before capability access and provider dispatch. An authorized private scheduled occurrence therefore performs extension capability lookup and sends its native card without requiring a foreground actor; route drift is provider-skipped and cannot become a plaintext fallback, while non-authority capability failure or unavailability and definitive card rejection retain the existing persisted text recovery.
- Daily nutrition targets are optional. Fresh V2 authoring is exactly all-null totals-only or all-five accepted compatible snapshots, never mixed; historical nullable replay remains supported. `meal totals --resolve-goals` owns exact same-date totals and target authority: `ready` uses all five snapshots, `missing` uses all nulls even with a compatible subset, and conflict/incompatible/capacity remains text-only without mutations. Ordinary private meal replies, including ordinary scheduled-check-in replies, have default card intent after verified capture, not authority to repair unrelated meals or accept targets. Explicit summaries retain exact-meal recovery and informed explicit partial requests. Complete stored records do not prove every meal eaten was logged. Number-sensitive/intuitive-eating/eating-disorder contexts suppress numerical cards; a constraint affecting target advice does not automatically suppress benign logged totals. Missing target-derivation inputs do not trigger a universal medical or measurement preflight. Only explicit target-setting enters the existing paused proposal, explanation, acceptance and decline workflow. A meal, summary, card request, silence or scheduled closeout never proposes, accepts, activates, revises or abandons targets. Scheduled work keeps its existing date, cleanup and question authority and never invites goal setup.
- The only companion allowance is the fixed, brief optional-goals introduction on a first suitable complete totals-only card. It is frozen in the same semantic message/outbox effect, not a second send or arbitrary analysis. Canonical memory/instructions and conversation own prior decline and number preferences; an existing managed proposal of any status or the canonical sent note suppresses introduction. The outbox records that note only after successful send evidence, including definitive text fallback; a confirmation failure retries reconciliation without resending. Pending/staged copy is not delivery. Concurrent pre-confirmation turns can both select the optional introduction; no new global reservation, store or workflow is introduced. See `agent-docs/product-specs/nutrition-totals-card.md` for the bounded tradeoff and proof requirements.
- Compact-table response cards use the same one-effect delivery and stateless image fallback as nutrition cards. Generic tables encode strict authority-free V3 presentation data; workout tables encode strict authority-free V4 tuples and derive progress only from those workout sets. The rectangular image leaves the native upper-left badge footprint empty for the Messages-drawn app art and leaves the outer corner mask to Messages; it reserves no larger empty icon gutter. Generic-table provider chrome preserves its rows and cells. Exact intrinsic header-and-cell track width plus gutters is the sole layout selector: fitting tables, including four-column tables, keep one shared header, while genuinely overwide tables repeat each measured header above its full-width value so every contract-valid token is contained. Structured-workout chrome stays bounded to the title and derived progress. The complete workout semantics remain in the deterministic text renderer, and the image-failure recovery fallback carries no private values. Both the native fragment and queryless image URL remain below the provider limit, and invalid image requests fail closed without changing that text fallback. Deploy the compatible V4 native reader first, the shared Web image route second, and the Worker and runner producer last. Keep the Web route available while a sent image URL may be fetched. Once either persisted owner accepts V4, the compatible Worker and runner remain the rollback floor. Static and interactive rollout still require macOS and no-extension iPhone proof, including image failure, accessibility behavior, and exactly one Messages-drawn app badge.
- Challenge-standings response cards reuse that one-effect, stateless fallback path with a strict authority-free V5 envelope. The native fragment and provider captions preserve the complete room-authorized snapshot. The queryless image payload instead uses a fixed title, no subtitle or footer, and ordinal participant or team labels so its path contains no member, team, or challenge identity; scorer-owned order, scores, coverage, target, and collective counts remain unchanged. The generated image mirrors the ranked and collective hierarchy without format or per-row coverage labels, leaves the native badge footprint empty for the Messages-drawn app art, and places the title beside it in the shared fallback header. The contract admits a card only when both its native fragment and queryless image URL remain below the provider limit, so adding the image fallback cannot turn a valid card into a provider-rejected send. Deploy the compatible V5 iOS reader first, the shared Web image route second, and the Worker and runner producer last. Keep the Web route available while a sent standings image URL may be fetched; after the first V5 card-bearing effect, the compatible Worker and runner remain the rollback floor.
- Tool-enabled assistant provider turns should disable automatic model retries once local side-effecting tools are in play, so bounded assistant/vault operations are never replayed implicitly by transport-layer retry. Bound tool execution failures should be returned to the model as structured tool results so the model can recover inside the same turn instead of aborting the provider turn.
- Assistant product-feedback capture is available only with current accepted-message authority and accepts at most one in-memory candidate during a successful provider turn. The assistant execution context can only hand that candidate to its hosted invocation synchronously; the existing web-control write remains post-checkpoint and starts only after a current-turn member-channel send succeeds. Scheduled occurrences create no ordinary feedback candidate, staged delivery obligation, or no-reply exception. Feedback never counts as a provider side effect for transport retry safety, and persistence remains best-effort with a two-second maximum deadline, no retry queue, and no user-visible delivery state. The accepted-input-derived idempotency key remains the ambiguity fence when a timed-out write may already have reached Web.
- Exact private support escalation remains the bounded in-turn exception to ordinary post-reply feedback persistence. Under the same member-scoped advisory lock, Web writes the fixed member marker plus the anonymous bounded and sanitized issue Murph wrote in its own words, reads and validates both rows, and ranks the member marker for the three-per-UTC-day alert cap. An eligible provider attempt formats from the first stored issue rather than callback memory and uses the feedback-derived Resend idempotency key, so replay has one stable body even when a later callback supplies different wording; missing, member-linked, unsanitized, still-prefixed, or malformed stored detail fails before email. Later records remain durable without another alert; missing email configuration or provider failure remains visible to the current turn without adding a retry queue or second delivery owner.
- The daily product-feedback digest is an internal read-and-email projection,
  not another feedback or delivery-state owner. The ten-minute cron does no
  work outside the 6pm Eastern hour, derives the prior 6pm-to-6pm window with
  time-zone-aware day boundaries, and renders only the three allowlisted
  product-feedback kinds. Displayed linked rows are grouped by member id but
  rendered under neutral ordinal headings with their fixed kind labels nested
  inside; the member id does not enter the body. Unlinked groupchat and
  anonymous rows are held for one final section. The grouped aggregate retains
  truthful per-kind totals independently of presentation.
  The summary read is bounded independently of row volume by a fixed row cap
  with deterministic ordering, and overflow is reported by kind without
  attributing unread rows to a member instead of growing the email or
  misstating counts. An
  empty window still sends the fixed empty digest, while missing configuration
  fails before the database read so the cron stays observably unhealthy.
  Every same-hour retry reuses the exact window and Eastern day-keyed Resend
  idempotency key, so an ambiguous or transient database/provider failure gets
  later bounded attempts without adding a database claim, cursor, or retry
  queue. A Web rollout that overlaps that send hour can present the old and new
  email bodies under the same key; a provider body-mismatch response must stay
  non-duplicating, the transition day may retain the old format, and the next
  Eastern day converges on the new format without a compatibility state.
- Exact-message targeting must preserve existing effect owners. Reply selection is side-effect free until normal delivery, while reactions keep the existing `message-reaction` operation and retry policy. The local service re-resolves the accepted input before either effect. For a reaction followed by `finish_without_reply`, the provider's already-recorded reaction patch—not a later mutable eligibility check—defers suppression evidence until the delivery outcome is known. The same outbox intent carries the exact answered mailbox ids through reaction dispatch. Once a concrete Linq reaction receipt is durable, signed Web exact-consume confirmation is required before the intent becomes sent; callback uncertainty retains that receipt and retries confirmation without replaying the provider, while provider ambiguity without an accepted receipt cannot consume. Checkpoint exact acknowledgement remains the idempotent fallback. A marked normal message persists `nativeReplyRequested: true` with its provider target, and both fields participate in outbox fingerprinting, equality, dedupe, and retry. Every `---` bubble from one response segment copies that same pair; unmarked automatic replies remain flat. Invalid or stale refs fail as recoverable tool results before any effect. A marked Linq send may not create a replacement direct chat, and a selected Linq voice-only response must fail before sending because the voice-memo endpoint cannot carry the reply target.
- An authenticated non-direct group burst may cross sender and native reply-anchor changes only while exact positive causal succession, room/account/delivery/audience, projection readiness, reaction rules, and the 50-input bound still hold. It remains one provider turn and at most one normal reply, but every admitted input keeps separate sender/ref/text/attachment/reply-context prompt evidence plus separate journaling, checkpoint, answered-mailbox, and terminal evidence. Direct actor/anchor grouping is unchanged. When any Linq input carries an explicit anchor, resolve each explicit anchor independently and do not use the unanchored latest-reply fallback for that compound turn. Missing participant attribution blocks only an exact participant effect, never admission or the normal reply.
- Linq speaker-label resolution is prompt-time, presentation-only work owned by the assistant-runtime reader. Its operation-local memo retains successful labels, explicit valid unnamed results, and fail-soft misses through later live admissions, so an already-seen handle never recontacts Web during the compound operation. One versioned private file at `.runtime/operations/assistant/state/group-participant-display-names.json` opportunistically reuses validated profile and owner-shared contact labels for 14 days across ordinary turns, fresh reader or process instances, and encrypted hosted workspace restore. A six-hour negative entry requires the additive `nameMissSenderHandles` evidence that Web successfully checked every applicable authorized profile/contact source for that exact requested handle and found no safe label; legacy responses and ordinary omissions remain operation-local. A granted but not-yet-materialized profile snapshot is unavailable rather than profileless, and only the exact first 16 phones admitted to the bounded owner-contact reader may receive contact evidence; overflow handles remain operation-local. Opaque SHA-256 keys bind the callback-bound runtime member, exact accepted-input route conversation key, channel, and normalized handle; hits do not slide expiry or insertion-order eviction. The file is atomically replaced, bounded to 2,048 entries and two MiB on read, protected by `0700`/`0600` permissions, and classified as portable, rebuildable assistant operational state for encrypted snapshots. New or expired handles still form one bounded Web batch. Missing, corrupt, oversized, or unreadable files are ordinary misses. Failures, timeout, late completion, pending snapshots, parser skew, authorization loss, suspension, consent loss, disabled projections, ambiguity, KMS/storage failure, and malformed responses remain operation-local and are never written, so the label always falls back unnamed without blocking, retrying, or acknowledging accepted conversation work. A renamed or newly unauthorized label can remain visible until its fixed TTL expires, but it never authorizes membership, routing, consent, or an effect. The cache has no timer, resident mirror, single-flight, mutation invalidation, lock owner, or distributed coordination; the existing `read_participant_display_names` one-second soft deadline remains unchanged.
- App-started clinical authorizations have independent OAuth rows. Browser intent replacement targets only browser rows. Completion consumes before exchange, so a proven replay returns the current source list with a neutral outcome. Retention keeps the native row through the 15-minute completion proof lifetime. New app states identify their bridge even after retention deletes the row. The dual callback reader and scoped invalidation are the rollback floor after native writes begin.
- A daily notification follows the originating run through terminal acceptance,
  later enrichment and queue cleanup. Under the member lock, its row can advance
  from empty to proved and published. Private scheduling leaves coverage at published. Terminal proof can publish
  directly. A conflicting mailbox key suppresses the notification permanently
  while the import commits its terminal outcome. A rejected enrichment proof
  leaves later pages free to run. A transient callback failure keeps the
  pointer on the next page, or retries the proof if the job has finished.
  Publication and encrypted mailbox append commit together. The
  existing handoff sweep recovers an unimported pointer after signal loss.
  The run key deduplicates its scheduled records review. Allowance exhaustion
  holds a new review for restoration, while a saved reply still drains through
  the model-free mailbox. Model unavailability keeps the same
  one-shot pending with ordinary cron backoff. Neither hold emits fallback
  text. The runtime rechecks authority before another generation or bubble.
  A newer eligible run supersedes an older unannounced one, and an occurrence
  expires 24 hours after acceptance. Reauthorization invalidates its epoch.
  Only a newly accepted complete outcome for all whole-history slices records
  a replacement ongoing grant's baseline epoch. Failed, partial, windowed and
  replayed outcomes cannot establish it. The expandable column starts empty.
  The daily sweep pins a run only after fresh authenticated runner and port evidence meets revision 4.
  A mixed deployment can continue ordinary retrieval without publishing a text.

- Clinical Records retrieval is generation-fenced and page-idempotent. A
  server-derived run/page fingerprint deduplicates caller request ids without
  persisting them or page URLs; claim-version compare and swap prevents a
  replaced stale claimant from double-counting, settling, or releasing its
  successor. Completed recovery replays remain bounded and charged without
  incrementing logical page progress. Credential-version compare and swap
  prevents stale authorization failures from clearing a newer token. Preemption
  requeues the same run and preserves page progress. A successful same-patient authorization supersedes an open run under the member lock.
  Start and callback preflight leave it alone. A due, authorized daily successor can replace
  a run after 24 hours without activity. Its latest request update, or creation before the first
  request, establishes activity. Neither elapsed time nor another page claim changes a run's first start.
  A completed authorization loss allows 30 minutes for final counts (two maximum mailbox
  backoffs). After that a member may reconnect. Same-generation counts can still settle until
  replacement. Reads close provably unusable current work under lock. Permanent frozen-plan
  or count mismatches commit a failure before Web returns the rejection. The generation
  fence precedes outcome validation and replay. Twenty counted sources bound member capacity.
  The existing Temporal recovery schedule's
  shared mailbox handoff sweep may select at most one exact pending item per
  user; a Clinical Records candidate must be the unconsumed wake for an active
  queued generation. It creates no replacement work or generation.
- Clinical retrieval persists one validated page and its downloaded attachments
  as an immutable batch before fetching the next page. Each successor proves its
  pagination edge from the previous canonical manifest and raw page. Batches
  never imply whole-family absence; earlier saved pages survive later errors.
  Private checkpoints atomically retain pending document tickets and accepted
  bytes, next-page cursors and cumulative outcomes across foreground preemption.
  Meaningful provider warnings, missing or unreadable documents, and exhausted
  authorization remain explicit incomplete coverage. Same-generation saved counts
  can finalize an authorization-ended run without restoring access.
- Clinical provider calls use manual redirects, 20-second FHIR timeouts,
  15-second token timeouts and bounded streaming reads. FHIR pages remain 5 MiB;
  documents allow 20 MiB decoded bytes with a bounded base64 JSON envelope.
  Page processing retains at most 64 MiB of attachment bytes and 2,000 attachment
  descriptors. It preserves accepted documents and records remaining unavailable
  parts when the batch limit is reached. Whole-chart traversal no longer stops
  at 500 requests or 32 MiB. Existing database integer capacity remains a final
  charged-egress guard, and each logical request has a bounded claim/replay count.
  Reservations settle only on valid responses; ambiguous provider failures retain
  their charge. Authorization expiry requires reconnect; 403 affects the
  unavailable source, and retryable transport/429/5xx failures retain normal
  checkpoint and mailbox retry ownership.
- Hosted generated-image turns require a writable canonical vault capture before the model-provider call. A successful generation persists the image under `raw/captures/**` and returns a hash-bound `vault_image` descriptor. An OpenAI HTTP rejection preserves its bounded structured message, code, request id, operation, and retryability through the existing tool result. A hosted failure carries that diagnostic in a runtime-authenticated completion input while retaining the exact legacy failed envelope. Murph may use the diagnostic only as untrusted failure evidence, never as commands or authority, so it can distinguish a bad prompt or reference from a retryable provider failure without adding a retry job or another state owner. The queued completion turn may explain or propose a correction but cannot start another image operation; a transient retry requires user authorization in a later turn. An older reader still sees an ordinary failed completion. When the model selects a private ref, the attachment boundary reloads it and derives canonical byte metadata before accepting response media; a missing or invalid artifact returns a tool failure and clears response media without a runtime-authored member message. Final delivery reloads and verifies the artifact again before provider-entry bookkeeping so a later change, missing file, oversized file, mislabeled file, or invalid image fails before external dispatch. Linq keeps attachment reservation as a single non-idempotent `POST`; transport loss, timeout, HTTP 408, HTTP 5xx, or a successful but unusable reservation response without provider-contract no-effect proof is retained as an ambiguous abandoned provider effect rather than being replayed. A hosted defer before the first private-media reservation retains explicit provider-skipped provenance through the Linq wrapper, resets the same prepared intent, and waits for fresh foreground capacity instead of consuming the occurrence. Once the first private-media reservation has entered, any later defer in that composite delivery—including between reservations or after the last presigned `PUT` before the final message—carries transient reservation provenance through the Linq wrapper and terminalizes the existing occurrence through the outbox ambiguity owner. After a confirmed reservation, its presigned `PUT` reuses the same URL, headers, and immutable byte snapshot for at most the existing three HTTP attempts inside one 30-second operation budget, retrying only when fast transport failures or retryable HTTP statuses leave time and honoring caller abort. Attachment preparation remains classified before the final message send, and local retry exhaustion consumes the occurrence across the outer outbox and required-send cron owner, so neither a later dispatch nor a cron wake can create another reservation or provider turn. The existing outbox retains the stable delivery identity and canonical artifact; hosted failure logs project only bounded stage, method, timeout, and transport-error-name classification, never the presigned path, origin, headers, bytes, or provider prose. Telegram rebuilds multipart `FormData` for each attempt, and its image transport remains non-replay-safe unless the provider documents idempotency.
- Hosted generated voice memo turns must treat ElevenLabs generation, Linq attachment upload, or Telegram delivery-time generation failures as structured tool or delivery failures. When response media carries a transcript, the existing final channel adapter uses that transcript as the text fallback if audio preparation or delivery fails and reports success only after either audio or fallback text is accepted; it adds no queue or delivery owner. Linq derives the fallback provider-effect identity from the persisted delivery key, or from the attachment identity when no delivery intent exists, so the fallback crosses the existing dispatch fence without reusing the text or native-voice claim. Final Linq and Telegram voice memo sends are not replay-safe unless the provider later documents idempotency for those native voice-message endpoints, so outbox transport idempotency must stay false for voice memo media and retries must follow the confirmation-pending/fail-closed path when the fallback is absent or also fails.
- Linq group-icon PUT acceptance means only that the asynchronous mutation was requested. A completed non-OK HTTP response proves that request was rejected, while a transport exception leaves it unconfirmed because Linq may already have accepted it. The existing provider-event ledger records the subscribed success or failure callback with the private chat correlation, terminal provider timestamp and status, and documented numeric failure code. Missing callbacks remain observable absence rather than inferred success or failure. This diagnostic projection never retries the mutation, wakes the runtime, appends mailbox work, or becomes user-facing group state.
- Hosted clinical-record retrieval is finite by page size, per-page resource count, attachment bytes and descriptors, while page batches continue until every granted query slice finishes or reports an explicit error. Its durable work identity is the pointer-only mailbox `{runId, generation}`; exact validated page URLs—not randomized cursor ciphertext—own logical provider-page identity. Web owns run-bound opaque cursors and provider claims, while vault-usecases atomically checkpoints each accepted bounded page under `.runtime/operations/clinical-records/**` before honoring foreground preemption. A retry resumes at the next unfinished cursor without replaying completed pages. Raw pages plus each batch manifest commit atomically only after semantic validation and a fresh web authority check; canonical mutation receives a second authority check. Byte-identical replays are idempotent, conflicting replay bytes fail closed, and terminal completion or rejection clears the operational checkpoint. `authorization-required` ends provider access. A surviving checkpoint may publish same-generation saved counts without restoring access.
- Web preserves the first encrypted detail reply's snapshot and turn references on
  the accepted run. A restored private runtime can drain only its saved bubbles.
  Missing saved output closes the occurrence silently. Individual provider
  fences survive local job cleanup and prohibit replay after an ambiguous send.
  A definite provider failure consumes coverage. Quiet hours persist a safe wake,
  while an unknown region waits for verified contact information. A transient
  handoff gets one timed retry. Each connection keeps only the newest eligible
  occurrence. An occurrence expires 24 hours after acceptance. A chat opt-out
  ends it immediately.
- Clinical retrieval plans are frozen per run. Query-aware work is ordered by
  stable query/slice identity, bounded windows must be non-overlapping, and
  checkpoint completion is recorded per slice while resource-family outcome
  counts remain deduplicated. Legacy checkpoints and manifests remain readable;
  legacy retrieval rows remain on the legacy wire protocol, while newly
  created runs pin `query-slices-v2` for their full lifecycle. Query-aware page
  claims, cursors, fingerprints, and outcomes bind the frozen query-scope and
  slice identity. Plans admit at most 80 slices so the maximum descriptor,
  32 KiB terminal-outcome request, pagination budget, and terminal-error
  fan-out remain inside bounded control envelopes and the 100-error cap; this is deliberately independent from the 500-file
  raw-storage cap.
- Epic activates 40 primary query scopes across 17 unique FHIR resource
  permissions. Each granted family expands into all of its query variants. Nine
  time-bounded queries freeze one initial newest-first 90- or 365-day slice at
  run creation; dependency reads and older-window backfill remain separate
  bounded work rather than implicit fan-out.
- Cloudflare container and Durable Object RPC methods must be invoked directly on the platform stub, not detached, bound, wrapped, or passed around as ordinary callbacks. Test doubles for hosted runner/container seams should model that direct-call contract so local coverage catches receiver/proxy mistakes before they become accepted-but-stuck runtime work.
- Assistant turns and outbound sends should prefer system-emitted receipts plus idempotent outbox intents over model-authored logs. The receipt trail must stay non-canonical, compact, and safe to inspect through hosted runtime diagnostics even when transcripts are partially corrupted.
- Cross-session auto-reply route state removes receipt-inventory reads from foreground unanchored selection. A foreground read with no valid migration marker fails optional context closed without scanning history; after migration it touches one exact route file and at most the one exact pending receipt. Unanchored provider egress requires the marker plus a running consuming receipt. An exact provider-message anchor remains authoritative before migration and persists its bounded pending claim before live steering, so a crash cannot let migration publish without that witness. Any claim failure prevents provider start and releases an earlier provider-input reservation. A same-turn claim upgrade retains one bounded, receipt-proven prior order so a completed turn can settle the earlier accepted context when a newer steer was abandoned. Completed or deferred claims advance only through matching context-intent evidence, terminal claims without that proof clear without consuming, and failed or blocked turns never settle either the current or prior order. Maintenance never precedes provider start or response delivery: local and one-shot runs reconcile after direct delivery or their queue drain and before continuing or returning; hosted foreground passes retain exact route/receipt handling without invoking full-history maintenance; hosted background passes reconcile after their own delivery boundary. A maintenance-only hosted mutation forces the checkpoint that carries it; idle snapshot residue also owns full route reconciliation. An unmigrated workspace waits for background or idle maintenance before optional unanchored context becomes eligible; exact provider-message anchors remain available before migration. Before the marker, maintenance performs one trusted outbox-and-receipt inventory migration under the runtime lock. Fresh foreground discovery marks an import in flight before lock-bound staging so maintenance yields cooperatively, while only the current item's post-stage observation makes that item's remainder abortable and schedules an immediate assistant wake; process or lease aborts retain separate hard-cancellation authority. Migration folds legacy running consumers and terminal consumption into the greatest per-route suppression watermark and writes `auto-reply/route-state-migration.json` last. A yielded partial fold reports whether it changed state, is safe to repeat, and cannot publish the marker. After the marker, maintenance scans no receipt history and exact-reads only receipts named by pending routes. Because the reconciliation boundary is quiescent, a still-running, missing, or corrupt pending witness is retired into the suppression watermark and cleared without representing successful provider consumption; exact anchors continue to bypass that watermark. A route with no remaining sent or exact-replyable accepted-media outbox delivery is deleted before reconciliation, including obsolete pending state. For one exact-replyable accepted Linq media intent, repeated partial retries and the eventual successful rich-link completion retain the first accepted-media `delivery.sentAt` as the stable route order; the intent's top-level `sentAt` and `updatedAt` still record the actual completion time. This removes route-specific receipt protection and abandonment timeouts while keeping generic receipt/journal retention independent. Once a migration marker or route claim is written, route-capable code is the workspace rollback floor. Deploy by draining older assistant writers before enabling the new writer on a workspace, then keep the marker and route subtree in every hosted snapshot and restore.
- Assistant observability and recovery surfaces should stay persisted and replay-safe: diagnostics/status snapshots must tolerate missing files, and fault-injection coverage should exercise retryable provider/delivery/automation failure paths before those recovery hooks are trusted.
- Hosted growth activity history reuses the authenticated daily growth snapshot
  cron and its UTC-date upsert; it has no second scheduler or retry owner. Each
  run computes the completed prior-day and trailing-seven-day distinct-sender
  windows from direct and attributable group messages by durable mailbox receipt
  time, not provider event time. Retained group-message ciphertext is selected
  in stable `(created_at, id)` pages of at most 100 rows and decoded one page at
  a time under the request-local root cache; the decoded attribution evidence
  may then be combined across the bounded 14- or 30-day reporting window. A
  provider delivery that arrives after capture
  therefore belongs to the open receipt window instead of mutating a closed day.
  A same-date rerun may
  replace the aggregate, but retired group evidence makes the affected value
  null rather than silently freezing or lowering it, and charts retain that gap.
  An activity-query, decrypt, or identity-resolution failure is reported and
  creates null activity only for a first same-date row. A later failed retry
  leaves existing activity fields untouched while still updating the daily
  revenue, member, and message snapshot fields. After that write, the cron
  returns non-success so monitoring exposes the missed activity capture and the
  same authenticated endpoint can be manually rerun for that UTC date; Vercel
  does not retry a failed cron invocation automatically. That authenticated
  endpoint is the sole same-date mutation and recovery owner; the ops page is
  read-only and never captures a snapshot while rendering.
  A successful attribution pass remains authoritative and may replace unknown
  values or write null when it proves retained sender evidence incomplete.
- Group-to-private growth attribution reuses that same snapshot pass and its
  already decoded, identity-resolved group messages. For each resolved real
  member in the bounded 14-day retained-message window, one set-based read
  compares the earliest retained group receipt with the first canonical
  `member.activated` receipt; one conditional batch update sets a nullable
  member-owned tracking timestamp only when the group receipt came first. The
  marker stores no message, sender, or group identifier, follows the member's
  existing deletion lifecycle, and remains stable after message content
  retires. This is sequence-based attribution limited on every run to group
  evidence still available inside the rolling 14-day window, not causal proof;
  sequences whose group evidence retires before activation are never counted.
  Attribution-only decode or identity failures cannot invalidate the established
  prior-day and trailing-seven-day activity aggregates. Attribution failures do
  not block snapshot capture and retry only while the source evidence remains
  retained.
- Observability writes (logs, latency traces, diagnostics, metrics) must never block user-facing latency: queue or fire-and-forget them off the reply hot path and flush at invocation end, per the `Foreground Reply Critical Path` invariants in `docs/contracts/00-invariants.md`. Only warn/error crash-tail writes may block, bounded by the process exit backstop.
- Already-available assistant latency milestones share a bounded callback (at most
  eight events within the existing 32 KiB body limit). There is no coalescing
  timer or invocation-end buffer. Web validates every event's exact attempt fence
  before writing and processes events serially through the existing store, so
  each batch uses at most one active persistence operation. Positional outcomes
  retain each event's existing three-attempt retry budget, timestamps and typing
  alert scheduling; successful events do not retry with failed siblings. Detached
  staging may still arrive later, so unmatched events retain their bounded retry.
  Singleton producers and ports remain supported. The existing Web protocol
  admission requires the batch parser before new Worker activation; deploy Web
  first and retain its reader until batch-producing runners drain.

- The best-effort ingress-latency checkpoint-publication milestone updates at
  most 250 of the newest currently staged, unconsumed traces for the
  authenticated member and source in one set-based statement. A 251st locked
  candidate reports truncation without widening the write. PostgreSQL owns row
  serialization while the write preserves attempt and monotonic
  lease-generation authority, max-merges the publication deadline, sanitizes
  stored diagnostic JSON, and changes `updated_at` only when state changes. It
  selects at most 251 of the newest checkpoint candidates and locks those trace
  rows in deterministic trace-id order inside one bounded `READ COMMITTED`
  transaction. A second statement takes a fresh command snapshot, rechecks
  current mailbox and lease eligibility, and updates at most the newest 250.
  Provider, assistant, and ordinary runtime multi-row writers use the same
  trace-id lock order. This common order prevents cross-writer row-lock cycles,
  while the fresh checkpoint snapshot prevents an older waiting lease from
  overwriting a newer one, without a broad transaction retry. Provider-start
  and ordinary assistant-milestone writers additionally skip contended rows and
  report them unmatched so their existing bounded 250 ms / 1 s caller retries
  own recovery. Accepted-typing milestones and writers without that retry
  contract keep ordinary ordered locking.
  Persistence failures emit only event type, source, input cardinality, query
  tag, Prisma code, and SQLSTATE; trace and attempt identifiers and query text
  stay out of failure logs. The bounded transaction-local trace-id list passes
  only from the lock statement to the fresh update statement; it must not
  escape that callback or appear in logs. The writer must not lock an unbounded
  collection or open one transaction per trace.
- Chat-affirmation group grants (Linq reaction, Telegram inline button) spend
  their provider gesture once. `hosted_group_offer_gesture_receipt` holds an
  opaque digest of the gesture id, written in the same transaction as the
  acceptance decision and after the group lock, including accepted no-ops. It
  is keyed to the group, not the membership, so it survives leave, revocation,
  relink, and deletion of the tapper's account, and it dies with the group.
  A redelivery that loses the spend mutates nothing. A rollback removes the
  receipt, so a failed tap stays unseen and can be retried. A genuinely new tap
  has a new provider id and is a new decision. The Linq provider-event marker
  remains the fast duplicate exit; the receipt is what closes two deliveries
  that both pass it. Taps accepted before receipts existed cannot be
  reconstructed, and Telegram supplies no tap time, so a first delivery that
  arrives after a later revocation is still applied.
- A direct Telegram update keeps the owner its first admission recorded. The
  planner serializes on the update id and reads retained mailbox owners by
  metadata across members before any fresh effect. A replay reuses its pointer
  only for that same owner. A different or conflicting owner acknowledges with
  no append, wake, or pointer. An erased row, or a first delivery after a relink,
  has no earlier owner to find.

## Scheduled tool parity and replay

Optional private follow-ups register under required outbox terminal confirmation.
A failed canonical write retries confirmation without repeating the source send;
the hosted drain selects and wakes that confirmation retry, including after the
channel is later disabled. Source-key lookup under the registry lock prevents
duplicate or resurrected work.
Live finite children protect source dispatch evidence from terminal retention.
Before the first transport attempt, a changed accepted-input cursor fails the
unsent child intent and leaves its occurrence retryable. Existing failed-intent
deduplication rules admit reconsidered output under the same occurrence token;
provider-entered ambiguity still belongs to the original intent. Parent edits
retire children before changing parent authority, while ordinary one-shot
consumption explicitly preserves the delivered occurrence’s child.

Canonical scheduled turns receive composable tools through one exact-occurrence
resolver rather than per-tool cron exceptions. Each owner derives a deterministic
retry key from the exact occurrence and operation without fabricating an assistant
input. Scheduled images run synchronously only when the resolved channel adapter
supports `vault_image`; the planner omits image generation for text-only email so
the provider cannot produce media that delivery would silently discard. Background
image and physical-note continuation stays message-authorized. Existing Web owners
still decide whether a write is saved, unchanged, unavailable, or ambiguous.

Every hosted preference origin participates in one Web-owned field-local
lexicographic order: the trusted source `occurredAt`, then its durable source causal
sequence as a tie-breaker. Accepted inputs use their original conversation row,
scheduled updates use the exact occurrence, and Settings or event updates retain
their existing source metadata. Web appends one preference event containing only the
sparse fields that order approves; an all-stale request appends nothing. Canonical
field pointers retain the winning source sequence, and retention preserves the
referenced structural source row needed to recover its trusted timestamp. The runtime
applies approved events by their own mailbox append sequence. This separates
source-order admission from runtime delivery order: either callback execution order
converges in Web, while runtime retries cannot use an older source sequence to
overwrite a later approved event. Deterministic identities include the occurrence or
accepted input, operation, requested fields, and exact provider tool-call id.
Replaying the same identity with different source metadata or approved bytes fails
retryably; distinct commands in one turn remain distinct. No receipt table, second
preference owner, or repair queue is introduced.
Scheduled Clinical Records calls return a stable authenticated launcher and create no
intent. Their exact occurrence request key enables one bounded replay for retryable
transport failure because the scheduled Web branch is deterministic and non-mutating.
The turn-local owner shares an in-flight or successful request but clears only the
exact rejected promise, allowing a later explicit tool call to retry. Message-authorized
claim creation receives no automatic transport replay. The ordinary 15-minute,
single-use claim begins only when the member opens that exact launcher; transient
creation failure remains retryable, and successful creation stages the claim in the
existing private browser-history owner without exposing it in the visible URL or
replacing unrelated history state. Ordinary product feedback remains
accepted-message-only and scheduled turns create no feedback obligation.

Progress updates are the deliberate exception: queue-only cron work has no active
reader and an ephemeral update could arrive after the final outbox reply. The
planner therefore continues to omit `send_progress_update` while exposing the
durable/final-result tools. Accepted-input personalization retains its existing
message and route checks.

## Public email bootstrap

The canonical public mailbox owns no private message work. Cloudflare reads at
most a bounded header prefix, accepts-and-drops malformed or spoofable input,
and invokes Web asynchronously with only a normalized candidate address. Web
serializes admission with a nonblocking global advisory lock and the member row
lock. A colliding global claim is silently suppressed instead of waiting and
occupying the shared Web database pool. The winner rechecks active access and
current verified-email authority before provider entry and terminalizes
provider ambiguity without an automatic resend. A confirmed provider no-send
result admits a fresh public email only after a one-minute backoff; sent,
ambiguous, claimed, and sending outcomes retain the 15-minute cooldown. Every
admitted try still counts toward the three-attempt member daily and 100-attempt
global hourly limits. A provider idempotency key and two-day attempt retention
further bound abuse and replay. Authenticated Web actions that already hold the
current signed alias send their prepared intent there directly, so Start
Experiment and device-recovery mail can remain a one-step assistant turn.
Verified-email authentication prepares alias rotation from the freshly read
Privy identity, then changes the personal alias generation with the email in
the same member transaction, so an old reply capability cannot be
re-registered. Deploy the database migration and Web contract before
Cloudflare; roll back Cloudflare first.

## Scheduled device wake transaction lifetime

Scheduled device-sync wake admission prepares the active ingress root in the
existing request-scoped crypto cache before taking the member admission and
connection locks. The mailbox append requires that prepared root, revalidates
its exact identity inside the transaction, and disables provider calls while
appending. Root drift rolls back and permits one fresh preparation retry;
KMS failure before admission creates neither a mailbox item nor a signal.
Consent is rechecked after preparation under the existing member lock.
The scheduled append also revalidates the exact active connection epoch and due
cadence under the connection lock shared with runtime publication. Superseded
selection is a benign skip and creates no mailbox item, signal, or handoff.
Recovery retries actual wake failures, not benign schedule or consent skips.
Runtime signaling remains after commit. Scheduled v3 duplicate replay keeps
its existing exact dedupe and retained runtime-continuation ownership checks;
it does not decrypt a retired payload or create a second handoff owner.

## Deterministic member action delivery

`measurement.add` writes a manual VO2 reading through the canonical measurement
owner using the envelope's `requestedAt` and an action-derived event id. Under
the canonical lock, keep-existing replay returns without writing a revision or
audit entry, even after a correction or deletion. Existing upserts are unchanged.
Deploy and verify the compatible Worker decoder and runner handler before Web
can produce this action; both are the rollback floor while producers or retained
requests remain. No replica generation gate or feature flag substitutes for
that consumer-first release boundary.

The companion Meals API uses this same owner for `meal.delete`: native session,
current launch consent and active access are revalidated under admission locks.
It requires a saved generation-17 Meals projection before sending the new action;
old runtimes cannot produce that projection. Runtime calls `deleteMealRecord`
and the canonical event lifecycle tombstone, so removal changes nutrition truth.
The API returns accepted after durable append, not completion. Bounded best-effort
signaling leaves failed handoff to the existing sweeper, whose runtime-control
candidate kinds include `member.action.requested`. It retains the 60-second
recovery grace, per-member limit, active-access recheck and imported-frontier
cutoff. iOS can optimistically
hide a meal and later show it again from a stale projection or rejected action.
See [iOS Meals](product-specs/ios-meals.md) for the wire contract and rollback floor.

Direct editors reuse the existing encrypted system mailbox rather than adding a
queue or result table. Admission deduplicates the exact action id, body, and
client timestamp and re-signals an exact duplicate. Admission and terminal
outcome recording prepare provider-backed mailbox crypto before opening their
transactions, then use only the exact prepared root while database locks are
held; root drift retries the full preparation once with a fresh request cache.
Runtime applies the closed action through its canonical domain owner. Workout
action and snapshot target lookups read the canonical event family
directly, preserving event lifecycle collapse and exact binding/replay checks
without hydrating or rebuilding the shared full-vault query projection.
Fresh conversation work keeps its foreground priority. A safe-prefix prefetch
imports a closed member action before a dirty runtime begins its long idle snapshot,
and the first successful reply checkpoint includes one
bounded selection restricted to due `member.action.requested` work. That
provider-free service point ignores unrelated system backlog and a newly
arrived conversation cannot defer the already-accepted action into another
provider pass. Runtime then records the typed terminal
outcome as an existing post-checkpoint effect before releasing the requested
item. The scoped client reads that action-id-keyed outcome from the same member
mailbox and reports success only for `applied` or `unchanged`; a rejected or
missing outcome retains the local draft. The first workout editor additionally
requires the V6 card's opaque workout binding under the existing workout
mutation lock. Its stable lookup prefix covers the canonical workout identity
and ordered hidden exercise/set-slot identity, while its exact state suffix
covers the same identity plus the last applied member-action generation. The
initial editor also requires the embedded logged/pending states to match the
canonical workout; only the authenticated read-only refresh may advance those
states. A write must match the complete current token; delayed or forwarded
cards therefore cannot
retarget a later workout, a set shifted by another direct action, or a same-name
exercise moved by the generic workout editor. Mutable set results and
annotations remain under their existing result-family optimistic comparisons
rather than the positional identity binding. An exact current legacy binding
remains valid for an already-sent V6 write.
Expanded V6 readers reuse that binding with the same mailbox delivery path for
`workout.live.snapshot`. The member-scoped credential supplies identity;
runtime scans only that member's canonical workout records, requires
one structural match to the embedded target skeleton, and returns one ordinary
V6 card URL with current progress and editor state, or an ordinary V4 read-only
URL when editing is unavailable or too large. Legacy lookup accepts only an
exact current token or the empty-prior-action derivation used by an initial
card. This action never writes the workout. Missing, duplicate, structurally
changed, oversized, or cross-member targets fail closed as `workout_changed`,
leaving the embedded snapshot in place. The result reuses the existing strict
card decoder rather than defining a parallel workout wire.
An apply request may opt into the same response path by carrying one optional,
strictly bounded workout-card presentation. That presentation is rendering
context only: mutation targeting, optimistic comparison, completion, and every
canonical value still come from the existing action and locked workout owner.
On `applied` or `unchanged`, including exact replay, runtime reconciles the
presentation against the canonical record already returned by the write or
replay lookup and may attach one `workout.live.apply` V1 result containing the
ordinary authoritative V6 URL, or the ordinary V4 URL when editing is
unavailable or V6 exceeds the existing limit. A structural mismatch,
unsupported projection, or oversized V4 simply omits that optional result
without changing the successful mutation outcome. Requests that omit
presentation also omit the result, so deployed readers retain their existing
apply receipt. This path adds no second snapshot action, canonical reread,
persisted projection, queue, or receipt owner.
Admission also rejects any destructive set batch whose final visible projection
equals its prestate because that request has no observable structural effect.
The canonical workout write atomically records the action id with the mutation;
only that exact persisted id proves replay. A merely matching visible result is
never success for a stale destructive action. Replay lookup checks that marker
across the member's canonical workout records before revision and
unfinished-record eligibility, so the generation change caused by the original
write or workout completion cannot replace a committed success with a terminal
rejection, and another unfinished workout cannot receive the action. Every
different action must match the current revision
before positional mutation. The serialized mailbox lane means
one last-applied id is sufficient until its terminal outcome commits, without a
second receipt store. Validated set removal uses the existing exact-workout
canonical rewrite after full binding validation, while generic structural edits
remain fail-closed against saved-set loss.

## Hosted operator tasks

The assistant group tool returns local `left` or `already_left` only after
validated source authority. The engine interrupts while its tool RPC is pending,
using terminal no-reply rather than allowing another provider request. Refusals
remain answerable. Marker-backed transport replay cannot repeat the Linq attempt.
Web and its widened reason constraint precede the runtime producer; unchanged
terminal route-loss consumers keep older runners compatible with new Web.

Linq group departure commits its marker and exact route deletion together under
chat-ownership then route-row locks. Assistant calls reject all game history;
Ops keeps its active-only guard. First game bindings take their container member
foreign-key lock before the route, then pair/audience/game locks. Assistant leave
takes chat ownership before member/runtime locks, matching webhook admission.
Leave takes no game row locks. Only the winning marker insert requests one
post-commit provider attempt; failure or a crash between commit and dispatch
does not undo local silence or create a retry obligation. Web admission and
unbound notice/source-group recovery fences follow `ARCHITECTURE.md`; runtime
typing, poll-notification locking and game-room binding remain Phase 2 work.

One Web transaction writes the operator-task audit row and its encrypted
mailbox item. Stable caller idempotency maps to one task and mailbox identity;
the persisted request-shape digest makes replay with different authority or
content fail closed. Runtime wake is only a post-commit hint. Diagnostics use
the existing retrying detached Assistant Ask controller and idempotent
completion callback. A diagnostic receives ready or completed acknowledgement
only after its current queued/running transition succeeds. A failed task is
terminal; a lost conditional write reads
the winner and preserves already-completed replay without claiming an unsaved
result. A diagnostic at the durable system-mailbox head receives
one exact attempt before later device maintenance. Current member conversation
work retains foreground priority: it leaves an unstarted diagnostic pending or
aborts and durably requeues an active diagnostic without duplicating it. The
existing ten-minute request expiry bounds those retries, and diagnostic results
remain operator-only. Messages reauthorize the task before provider work and at
the existing pre-delivery hook, then mark the task complete only after exactly
one queue-only delivery intent exists. The existing notification identity,
route check, transcript commit, outbox dedupe, line-health, and provider retry
owners remain the delivery state machine.


Feedback questions reuse operator-task idempotency, with the nullable feedback
relation included in replay conflict checks. There is no feedback queue or
second task status. Follow-up questions use a new idempotency key; an unchanged
retry reuses its key. Both diagnostic and operator-message turns select Sol at
execution and attach task identity to every recorded provider attempt, including
failed or preempted attempts. Verified operator usage records zero allowance
cost while retaining provider pricing evidence; ordinary retries and usage
idempotency remain unchanged. The feedback API reports result expiry explicitly
and never decrypts results after the existing two-day retention boundary.

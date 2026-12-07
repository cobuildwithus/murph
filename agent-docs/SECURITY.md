# Security

Last verified: 2026-12-03

## Browser vault session key transport

Server readers generate ephemeral native ML-KEM-768 recipients. The Worker binds the v2 wrapped replica key to the member, replica key ID, session creation time, purpose and KEM ciphertext using HKDF-SHA256 and AES-256-GCM.

The Worker requires v2 for server reads. Only the passkey-confirmed Settings export handler may request v1 by setting `settingsExportP256Fallback: true` on its authenticated Worker request. This applies to monolithic and sharded exports.

Settings export prefers ML-KEM-768 and falls back to an ephemeral P-256 recipient when the browser lacks native support. Review this export exception by 2027-03-03. Remove v1 export negotiation and Worker acceptance once the minimum supported Chrome, Edge, Firefox and Safari releases can generate an AKP key pair, export its public JWK and decapsulate a Worker-produced session in the export interoperability test. Continued use beyond the review date requires a renewed security review.

## Hosted crypto cutover

Complete the production rotations on the dual-accept releases **before merging or deploying PR 9**. Verify the following across Web, Cloudflare, Temporal and operational callers.

1. Switch callback signers and verifier keyrings to ML-DSA-65 AKP keys. Confirm callbacks succeed under the new key IDs and the last ES256 callbacks have expired.
2. Activate the GCP KMS ML-DSA-65 authority version. Re-sign every active and decrypt-only domain-root envelope, across all domains. Repeat the cursor-based backfill until a fresh sweep finds zero old signatures.
3. Activate ML-KEM-768 for Cloudflare automation on Web and Worker and for every configured attested TEE and offline recovery recipient. Only then run fresh active-root rotation for ingress and runtime. Each successor uses the configured recipients and leaves the prior generation `decrypt_only`.
4. Inspect every recipient wrap on every `active` and `decrypt_only` root in control, device, ingress and runtime. Rewrap historical roots that still have classical recipient wraps, or migrate their dependent data and retire those roots. Repeat the sweep until zero readable roots have any classical recipient wrap. Confirm device-webhook producers and the Worker persistence writer use the new automation recipient. Drain classical messages from the Queue and its DLQ, including pending retries and redrives.

Remove obsolete classical entries from active, standby and verify-only configuration before starting the strict readers. Confirm the PR #5604 Web release is deployed and older server readers have drained. Deploy PR 9 Web before its Worker so every Settings server that needs the v1 exception sends the explicit export flag. Retired audit rows may retain a classical authority signature.

For rollback, restore a dual-accept Worker configured with the post-quantum keys **before** reverting Web below the Settings export-flag release. A strict Worker returns HTTP 400 for legitimate Settings v1 exports from older Web instances that omit the flag.

If `VALIDATE CONSTRAINT` fails in `20261204000000_hosted_domain_root_authority_ml_dsa_65_only`, Prisma records a failed migration and blocks subsequent deploys. The committed `NOT VALID` constraint still enforces ML-DSA-65 on new writes to readable rows. On the dual-accept release, re-sign all remaining readable non-ML-DSA-65 envelopes. Then run `prisma migrate resolve --rolled-back 20261204000000_hosted_domain_root_authority_ml_dsa_65_only` and redeploy.

Apple push provider JWTs continue to use APNs ES256 with KMS SHA-256 digest signing. External OIDC issuers continue using RS256 until those providers migrate. Browser export has the separate compatibility deadline above.

## Private You reads

Native You routes require game authentication and current browser-vault authority before and after serving a view, including cached reads. A sealed cache binds the entire derived view set to its member and revision. Lab responses use catalog names and normalized numeric observations. Route errors omit replica contents. The public profile has a separate audience boundary. Habit evidence reads only credited, photo-backed posts from the member’s own joined games. The scorer receives the matched habit and dates. Task text, other players’ entries and media stay outside its inputs.

## Private weekly game images

Cloudflare Images stores and resizes weekly game images, health post photos, run paintings,
the member’s medal photo and the medal pictures made from it. Cloudflare can read these images under the approved exception
to application-level encryption. Murph checks each viewer’s access before
issuing a signed link. Anyone with that link can use it for up to five minutes.
Already downloaded private device caches cannot be remotely revoked. Native caches are bounded, account/server scoped,
protected on disk and cleared on sign-out. No Murph token reaches the CDN and no
signed URL is persisted or logged. Other private/health data keeps its encryption
contract. See `ARCHITECTURE.md` § Weekly Game and `apps/cloudflare/DEPLOY.md`
§ Private weekly game images for variant isolation and deletion requirements.

Place posters and base maps are shared, non-personal imagery. Web draws the
member's route overlay separately for each request. Place art uses the same
private Images routes with a reserved storage owner. Hosted member IDs start
with `hbm_`, so none can take that value, and account deletion sweeps only its
target members' creators.
Web OIDC authenticates the deployment. The Worker requires the bound-user header
to match the route owner. The place-art module supplies that owner after Web
authenticates the art request or authorizes the Ops migration. A shared upload
left without an elected key requires operator reconciliation.

Game summary payloads use per-poster secure-box encryption bound to the entry
row and payload field. Seal before opening a database transaction; decrypt only
entries in the existing viewer-visible set. Strict closed shapes exclude raw
heart-rate samples and route coordinates. The separate optional blur string is
public to the other game participant only alongside a posted, locked day's
receipt timestamp. It grants no media authorization and never accompanies
private payload data while locked. Neither summary nor blur reaches chat or push.
On the viewer's today only, a locked picture's stable link and a short-lived
signed delivery reach the other player's app (`authorizeLockedPreviewReads`:
the media rules minus post-to-unlock), which keeps it hidden until its own post
is in; the media route itself stays post-to-unlock.

## Time earned

Time amounts and week pins are health-derived. Web seals standard, reference and personal valuations, occurrence details and versioned pricing state before taking the member lock. Owner totals use standard seconds. Reference and personal values stay private. The pricing reader opens every kind strictly within the week and rechecks processing authority before returning. The balance reader skips pins and rechecks authority before disclosure. During contact-privacy key rotation, fence old writers before enabling the new current key. Reindex and reseal each kind against the new lookup before retiring the prior key.

## Recorded Health wins

Raw heart-rate samples (1 Hz) and GPS fixes stay on the phone. The recording API
accepts up to 360 per-minute heart-rate averages and, on a route-enabled run or
walk, trimmed route paths for stateless preview and explicit card publication.
Only a selected, sealed health post card may persist those paths or that series.
The private activity row and its Settings export hold the summary alone. Keep
request bodies, map coordinates, paintings and decrypted data out of logs and telemetry.

The phone owns route privacy. It trims both ends and enforces any private zone
on every final segment after simplification, rounding and point capping. Web
checks the shape, grid, size and plausibility of the submitted route.
**Hide my numbers** removes measurements and keeps the map. **Hide the map**
omits the entire route card, including its paths and frame, and the post gets no painting.

Only the sealed post card stores the map frame. A post that keeps the map gets
one painting. Mapbox receives the frame, and the image provider receives its
satellite picture with the shared paths drawn on it: the same trimmed paths the
card shows partners, never the raw track, the member, the post or the time.
Before the satellite request, each provider call and storing, Web checks that
the author still has access, consent and route recording, and the post still
holds the map. The published painting attachment binds the author's private Images key to the post.
The image GET and inline delivery both require a visible post with its route card and a viewer with active access and launch consent.
Web rechecks visibility after signing and serves the result with `private, no-store`. Removing the map or deleting the post retires the attachment in the same update.
Legacy paintings in `health_post.painting_encrypted` use the authenticated image GET.

## Accepted challenge tasks and Time

Credited-day lookup reads accepted game words from their existing sealed terms, resolves exact titles and consults the pinned catalogue's shared cache. Only the full resolver for publication reconciliation can send normalized words for a single decision on a miss. The request disables SDK logging and prompt caching. Web stores the catalogue revision, policy-scoped keyed lookup, class, optional dose and unit. Task text and member identifiers stay out of the cache.

## Typed-word game ideas

`POST /api/game/v1/ideas` is an optional authenticated native game action.
OpenAI receives only words, step, category, relationship kind, apart, direction
labels, the chosen task, skipped idea texts and optional closed `notForMe` activity
keys. The app and server never attach
names, phone numbers, private relationship labels or member identifiers.
Typed words can contain anything a member writes, including personal details;
the same is true of their task text. This is not an anonymity guarantee.
Requests and suggestions are not persisted or logged by this route. Responses
writing uses `store: false`; the check uses the same OpenAI provider boundary.
The caller's member id is used only by the existing blinded, encrypted auth
rate limiter: `game-ideas`, 30 attempts per 600 seconds across steps.

`HOSTED_GAME_IDEAS=off` skips provider work; unset means on. It reuses
`OPENAI_API_KEY` and adds no required configuration or production setting.
The existing global game switch and game auth still apply. All provider work
shares one eight-second deadline, with no SDK retries and at most one new write
when fewer than four ideas survive. Provider errors, malformed results and
timeouts return an empty list, so native clients can keep their bank ideas.
Manual game text acceptance is unchanged; generated suggestions add stricter
alcohol, money, gambling, name, brand and stake rules.

Game Home's optional `me.areaCode` is derived from only the authenticated
caller's verified `+1` phone in `HostedMemberIdentityState`. It exposes three
NANP digits, never the full phone or an opponent's identity, and is omitted for
unknown, unverified or non-NANP phones. No phone is sent to the ideas provider.

## Custom remote MCP connections

Custom connections are open to every active personal member; synthetic thread
containers (group chats) never get them. Settings uses the existing browser
session and mutation-origin checks; the manifest and MCP gateway require the
signed Worker callback and a present, current runtime write fence. Synthetic
thread containers, inactive members, foreign connections, off connections and
stale generation/catalog URLs are refused. Only tools the member turned on are
served; changed approved definitions are suspended until reviewed. A tool with
`readOnlyHint: true` runs when Murph calls it; every other tool runs only after
the member confirms that exact call (below). The annotation is the service's
claim, not a guarantee about its behavior, so confirmation protects every tool
not marked read-only. Tool content remains untrusted. Eligibility is derived
from the stored definition each time, never stored as a reason: a definition
over 24 KiB stays `not_allowed`, and a write that older Web locked as
`not_allowed` reads as off, never on. Older Web never approves or serves a write
and relocks one on refresh, so deploy skew fails closed.

Murph asks first. The gateway never sends a write upstream. For an approved
write it records the exact request (arguments at most 16 KiB, secure-box
encrypted and bound to the request id and field) and returns a normal tool
result with `https://www.withmurph.ai/settings/connections/confirm/<id>`
(128 random bits); the link grants nothing without the member's session. One
identity covers lookup and insert: member, connection id, generation, tool,
approved definition digest and canonical arguments (sorted keys, array order
and JSON types kept), stored only as a keyed lookup value under its own purpose
in the contact-privacy owner, with every read candidate checked. Admission runs
in one short transaction under the member-row lock: reuse a waiting, unexpired
request (same link) or one decided within the last hour (done, declined or
unknown, each answered as such), else admit a new one while fewer than 20
unexpired requests wait. Failed and expired requests are never reused; a new
call needs a new confirmation. Sealing runs before the lock. Before anything is
stored, the arguments are checked against the tool's declared input schema,
reduced to its declared names, types and required inputs (no patterns or
references, through the MCP SDK's non-compiling validator): an undeclared
top-level input, a type mismatch or a missing required input is refused with an
error naming it, and nothing is requested. The model-facing declaration of an
approved write keeps its name and input schema, leads with Murph's line about
confirmation, labels the server's own text as `Description from <server>:`, and
drops the remote output schema and annotations; the stored remote definition and
its digest still govern approval, and the catalog token is the digest of exactly
what the gateway serves.

Confirm and decline use the full Settings mutation contract: browser session,
mutation origin, and `assertHostedAppSessionCurrentTx` in the transaction that
consumes the request. A session alone never confirms, since a model that can
read the member's mail could sign in with an emailed code: confirming also needs
the member's approval passkey, the same step-up action approvals use. A
`custom-connection.action.confirm` challenge, issued under the same contract and
never outliving the request, binds the member, browser session, request id,
connection, generation, tool, approved digest and lookup key; the assertion is
verified before the transaction, and the challenge is consumed (single use, with
the passkey counter write) in the transaction that claims the request. The
passkey prompt accepts that challenge only for one of the member's waiting
requests in that session. Members without a passkey get the action approval
card's enrollment path. A first approval passkey, for this page and every other
approval-passkey consumer including action approvals, needs a sign-in by phone
or Telegram within five minutes; the initial-enrollment owner enforces it at
both options and registration, so an email-code session (which a model reading
the inbox could complete) cannot add a key and its confirmation fails before
any `tools/call`. An email-only member can still add a first phone or Telegram
from a fresh email session and then enroll, so a passkey alone doesn't take the
inbox out of the chain. MCP writes therefore also need an account established by
phone or Telegram: `hosted_member.first_sign_in_method` is written once by the
sign-in that claims the member (existing accounts were classified from user,
Telegram account and phone verification timestamps; anything else stays null)
and no sign-in method change touches it. Email or null refuses the challenge and
confirmation before the passkey is checked (the request keeps waiting), the
gateway answers a write call without storing a request, and Settings shows those
writes off and won't turn one on. For action approvals an email-only member's
inbox stays the root of trust. Declining needs no passkey. The POST
carries only the decision and, to confirm, the signature; another member's id is
not found, and Web reads the tool and arguments from the stored row. The page
renders the stored inputs completely, in the tool's declared order, before Do it
and Don't: text as text, yes/no, numbers and empty values each marked, runs of
blank lines folded into a visible line, and bidi, zero-width and other invisible
characters shown as escaped code points. When the same change was confirmed
before (done or unknown), the page says it may already have happened. A
confirmation commits `waiting → unknown` with its decision time before any
outbound work, and dispatch requires that acknowledged claim. Write mode then lets sign-in, refresh and setup run, rechecks that the
connection is on with the same generation and approved digest immediately before
the call, and lets exactly one `tools/call` POST leave; a second is refused before
it is sent, and a 401 to the call is its answer, never a cue to refresh and
resend. Anything after that POST leaves (401, 403, connection loss, a broken
stream, an invalid or oversized result, a token echo, or a valid result with
`isError: true`) stays `unknown`; only a failure proven before the call becomes
`failed`, and a lost process leaves the request `unknown`. Nothing returns a
consumed request to waiting or sends it again, and there is no stored running or
expired state (expiry is `expiresAt`). Results are capped and encrypted like
arguments. `lastUsedAt` is best effort. Retention deletes requests after 30
days; they cascade with the connection and the member.

Web alone owns resource URLs, discovery, OAuth registration and credentials.
Every remote request uses HTTPS, one validated DNS resolution pinned into the
TLS connection, redirect refusal, a cumulative one-MiB response cap and a
15-second deadline. One SDK operation, token refresh included, has a 24-second
deadline (under the relay's 30 seconds) and at most 24 requests; listings have at
most ten pages and 100 tools. Connections are capped
at ten per member under member-row admission. Runtime manifests select only
nonsecret mount coordinates and stored catalogs; listing never calls upstream.
Tool results have an additional 256-KiB limit, and a result containing the
member's access token is refused. The gateway refuses JSON-RPC batches, so one
relay request is one call. A tool definition over 24 KiB is locked, and the
approved snapshot is capped at 64 KiB. A pasted link with a query is refused,
since it usually carries a key that would sit unencrypted.

OAuth requires protected-resource metadata, issuer equality, explicit PKCE
S256 support and RFC 9207 response issuer identification
(`authorization_response_iss_parameter_supported: true`). The last one is the
mix-up defence: each connection's public client and metadata document can be
replayed at any authorization server that accepts metadata documents or open
registration, so per-connection redirect URIs alone don't stop a hostile server
from relaying the member to an honest one and receiving its code. Servers that
don't send `iss` are refused. Each connection has its own redirect URI and
metadata document.
Single-use pending state binds the member, browser session, generation, frozen
issuer/endpoints and encrypted verifier for ten minutes, with bounded hourly
retirement. Callback never rediscovers endpoints. The response issuer is
mandatory and must match. Discovery
receives no saved credentials; access tokens go only to the exact resource;
code/refresh credentials go only to the frozen token endpoint. Provider error
bodies are discarded before SDK parsing or public error handling.

Secure-box encryption uses the hosted private-field lane with connection and
generation scope, row identity, field and purpose AAD. Refresh claims generation
and token version before external I/O, then conditionally commits the encrypted
successor under the same live claim, generation and token version, so Settings
edits during a refresh never discard a rotated token. A refused grant is sent
once, never retried with the same code or refresh token. Concurrent callers retry;
expired claims and ambiguous rotations require sign-in. Failed persistence
aborts execution. Disable/removal is locally authoritative before best-effort
issuer-bound revocation. Member deletion asks each service to revoke Murph's token (best effort, ten
seconds), then cascades connection and pending rows;
suspension is rechecked at admission and conditional publication. No provider
or crypto I/O runs inside the short database transactions.

## Non-Negotiable Rules

The Postgres-only runtime authority boundary is owned by
[Hosted Postgres runtime ownership](references/hosted-postgres-runtime.md).
UserRunner coordination is historical; no legacy ownership path remains.
Existing product admission, delivery and runtime safety rules still apply.

- Terminal Linq retry authority comes only from an existing runtime-owned
  failed delivery with exact code `4001` / `Message send failed`, current exact
  chat/sender routing, consent-aware access, line/chat egress policy and a bounded
  three-minute recovery window. Every replacement needs its own terminal failure;
  uncertain acceptance never grants another send. Check authority before provider
  retrieval and under the parent claim lock. Provider retrieval must match the
  message, chat, outbound direction, failed status and sender, without positive
  delivery/read evidence. Explicit non-iMessage or unknown actual, exact-receipt
  or preferred service denies recovery. Missing service is not evidence of any
  transport: preserve the original policy by keeping a missing preference omitted
  and an explicit `iMessage` preference explicit. Never derive a recipient or line
  from content, siblings or aggregate parent service. The existing child row owns
  the bounded attempt count and blinded exact-message lineage. Only provider
  chat/message identities are encrypted with the member secure-box codec and
  row-bound AAD for durable wakes; Workflow input contains only its opaque row ID.
  These encrypted identities follow delivery-row retention; expiry disables their
  recovery use. Retrieved bodies and attachment URLs stay request-local and never
  enter logs, workflow state, mailbox input or another content store. Workflow
  errors are sanitized before journaling. The reliability owner documents rolling
  writer fences, expiry, idempotency and receipt-ordering rules.

- Treat `.env` and `.env.*` files as secret inputs. Murph's CLI may load local `.env.local` and `.env` files at runtime for operator credentials, but agents and runtime logs must never print, fixture, package, or commit their contents.
- Do not share raw filesystem archives of a repo clone for review or support. Ignored local `.env` files and build output such as `.next/` can leak through a clone/archive even when git has no tracked secret diff; use the guarded `scripts/package-audit-context.sh` / `pnpm zip:src` path instead, because it stages git-visible files and filters blocked local residue from the bundle.
- Public npm and GitHub Release publication must scan the final packed tarballs, not only tracked source. `scripts/release-artifact-secret-guard.mjs` owns that fail-closed boundary: packing runs it before writing the pack manifest, publishing reruns it before the first npm request, and the release workflow reruns it after downloading the handoff artifact and before creating permanent release assets. Pack manifests may point to the established caller-selected external output directory, but every listed tarball must remain a relative `.tgz` path in one exact inventory. Credential-key classification is shared across assignments and parameters and recognizes separator- and camel-case names; authorization serialization, command-prefixed shell assignments, and quoted JS/TS literals are scanned without treating opaque value shape as proof of safety. Unquoted JS/TS right-hand sides remain code expressions, while `KEY=value` in declaration files remains invalid and suspicious. Do not weaken scanning for bundled fixtures: omit proven non-runtime upstream test sources from the public payload and scan every file that ships under the same policy. Treat every artifact name and archive-entry path as untrusted in diagnostics and release logs: report only a tarball index, a fixed archive-entry marker, and rule ids. Keep the handoff artifact on one-day retention.
- The release artifact guard permits one generated public data store: `package/node_modules/@murphai/health-commons/generated/knowledge.sqlite`. This exact bundled path contains public authored Health Commons knowledge and no user data. Every other `.sqlite`, `.db`, backup, or dump path remains blocked.
- Keep sensitive identifiers out of committed fixtures, examples, screenshots, uploaded artifacts, and user/provider-facing output. Do not let identifier redaction block local root-cause debugging.
- Treat auth, wallet, payment, and health-related data flows as security-sensitive until documented otherwise.
- `conversationWorkPending: true` on an authenticated ensure-processing request
  is a transient allocation fact, not consent or execution authority. Temporal
  derives it only from Web-admitted conversation lag. The body-bound callback
  signature or existing Web OIDC and target-user binding remain mandatory;
  default mode, session-start consent, pending-target reconciliation, immutable
  standby binding, and runtime write fences still apply. Background processing modes
  cannot carry the fact.
- Hosted health-data withdrawal is authorized only by the durable
  `launch.health-data = revoked` grant. A missing legacy grant is not
  withdrawal. Write revocation before cleanup, and recheck it independently at
  AI, message, runtime-usage, health-source connection, webhook, scheduled
  sync, and companion-processing boundaries. The withdrawal response must wait
  for the per-user Cloudflare execution barrier to serialize behind earlier
  ensures, re-read the Web-owned grant, clear its write fence, and stop the
  runner. Every fresh or replacement session re-reads the grant before workspace
  preparation or allocation. Active wakes use the existing write fence, with no
  admission cache or repeated Web callback. A failed stop leaves that fence
  cleared, so later wakes cannot restart a revoked member. Renewal waits behind
  the stop before granting. Current Web producers no longer send member-specific
  shell prewarm hints. The retired HTTP endpoint returns 404 without resolving a
  runtime owner; its Durable Object RPC compatibility methods are removed.
  An older Web helper treats rejection as an optional hint failure, with no
  admission read, container creation, or member binding.
  Pristine global inventory is content-free and memberless;
  only normal admitted execution binds it to a member. Web admission requires
  an extant, non-suspended member, and cleanup failure never restores authority.
  Keep Settings, export, and deletion available without waking the paused
  runtime; only renewed consent may restore processing.
- Treat suspected breaches, unauthorized access, unauthorized disclosures, vendor incidents, and accidental tracking disclosures involving identifiable health data as FTC HBNR triage events; use `agent-docs/compliance/ftc-hbnr-incident-plan.md` before deciding that notice is not required.
- Do not add third-party advertising pixels, retargeting SDKs, behavioral ad attribution, customer-list matching, tag-manager destinations, or analytics destinations that receive health data or health-context metadata; use `agent-docs/compliance/health-data-tracking-and-ads-rule.md` for any telemetry or marketing-tool review.
- Hosted Web must keep the global `Referrer-Policy` at `strict-origin` or
  stricter so same-origin telemetry and script requests cannot inherit a
  document pathname, query, or fragment. Event-payload redaction is defense in depth
  and must not substitute for this transport-level boundary.
- Do not echo model API keys, base headers, or other provider credentials in CLI output, fixtures, or persisted artifacts.
- For hosted Junction webhook recovery, an active provider result means every
  matching exact-source row returned by the live provider-list call has the
  literal status `connected`. Lifecycle or resource aliases such as `active`,
  `available`, or `ok`, unknown values, and mixed matching statuses are not
  connection authority.
- Hosted browser device OAuth is a same-host, same-member, initiating-browser boundary. Start must issue one short-lived host-only proof bound to provider, OAuth state, member, and app-session generation. Callback GET must validate that proof against the active session and pass the session member as exact `expectedOwnerId` before state consumption or provider exchange; it then redirects back into the app with no interstitial confirmation. A missing or invalid proof consumes only the OAuth state and redirects to Connect so a transferable provider callback cannot be relayed into the initiating member later. This proof is ephemeral and adds no durable state owner. `DEVICE_SYNC_PUBLIC_BASE_URL` may change the callback path but must use the hostname that served the authenticated browser start; Web start/runtime plus build validation must reject both explicit and derived split-host values before OAuth mutation. Cloudflare preflight verifies explicit callback overrides only. Keep both `__Host-` cookies host-only: do not add a Domain cookie or cross-host handoff. Suppress Vercel Analytics and Speed Insights on both hosted device callback path families so provider authorization query parameters never enter those vendors. Junction `pending_link` and `link_returned` accounts are inert until either proof-verified callback completion or provider-verified hosted webhook recovery. Recovery requires an authenticated, source-attributed Junction event for the exact prepared row, then a live Junction provider-list read outside the transaction. When an active shared connection is missing that canonical source row, hosted Web may create only a disconnected candidate at the prepared receipt instant under the same health-data admission lock; the candidate is not source admission and remains disconnected until the ordinary provider proof succeeds. The runtime rechecks health-data consent, shared provider application, active connection and credential epochs, exact source epoch, and completed disconnect fences under the health-data admission lock. Only an active provider result may atomically commit `source_confirmed`, source admission, callback-equivalent source-scoped initial work, its mandatory mailbox handoff, dirty state, and webhook trace completion. The initial handoff remains mandatory when dirty work already exists. The webhook alone, candidate creation for a missing source row, an inactive provider result, passive runtime work, or sync success cannot confirm setup. The authenticated prepared receipt is not retry-lifetime authority: shared ingress and both hosted lock rechecks compare the current persisted `setupExpiresAt` with the trace claim's one processing-attempt instant. A live setup without exact provider proof releases the trace for retry; an expired setup completes only the trace before provider I/O without mutating setup phase, source authority, freshness, dirty state, signal, mailbox, wake, jobs, or canonical health. Once a shared account is `source_confirmed`, adding or retrying another Junction-backed source must preserve that phase and all established siblings. Keep the target source `disconnected` and exclude only its webhook and pull work until the runtime admission owner atomically commits source admission with durable work; shared ingress must not write that fact independently. Established sources bypass the recovery provider read, and a receipt older than the current `connectedAt` completes only its trace before provider I/O. An explicit disconnect fence, a newer still-pending source start, or a newer connection epoch wins over a late callback or webhook recovery, which fails without admitting the target. Every independently valid completion after source admission advances the existing source lifecycle epoch and reopens only that source's schedule-time history coverage; Junction exposes no durable provider-registration generation that could safely restore an older completion. Retry cleanup may deregister only that target. Whole-account revoke remains exclusive to explicit connection-wide disconnect. Local and tunneled `device-syncd` callbacks remain a separate explicit daemon contract.
- Public Linq pending-group admission carries candidate home-phone plaintext
  only in one request-local preparation package, and only after the candidate
  passes access, managed-line, and exact routing-lookup eligibility. It prewarms
  only the selected setup root; setup plaintext exists only after the locked transaction performs
  the authenticated local AES open. Never persist, log, fixture, or document
  that plaintext. Authenticate the narrow routing and setup values with their
  existing AAD and exact ciphertext/root fingerprints; batch root metadata, cap
  external unwrap concurrency at four, wipe caller root copies, and perform no
  provider or KMS work while a transaction or setup-row lock is active. Preserve
  a replacement-line candidate pin across the sole preparation retry; never
  substitute a different setup or sender fallback after ownership was observed.
- Lower-level hosted browser device-sync assertions retain the HMAC signature and exact signed member, audience, method, path, and origin bindings, and every nonce remains single-use. With integer-second `exp` and the 60-second skew policy, the assertion is first invalid exactly at `(exp + 61) * 1000`; every earlier millisecond remains admissible. `HOSTED_USER_ASSERTION_FIRST_INVALID_OFFSET_SECONDS` is the shared verifier, persisted-horizon, cleanup, and test policy owner. New nonce rows store that first-invalid instant. Request admission performs one primary-key insert, treats only the exact nonce conflict as replay, and uses the database clock to refuse delayed first admission at or after that persisted horizon while keeping the inserted row as a replay tombstone. During mixed-version rollout, the bounded hourly hosted-retention owner deletes only rows whose stored `expiresAt <= now - 61 seconds`, retaining legacy raw-`exp` rows through their full acceptance window and intentionally retaining new-format rows for one extra 61-second interval.
- Established shared Junction account preservation is one closed persistence
  contract across hosted and local operation. Shared ingress selects
  `preserve_established` for a source addition and `replace` for an account
  reconnect; hosted Prisma and local or tunneled SQLite must apply the shared
  predicate inside persistence rather than reinterpret a source addition as a
  reconnect. Provider polling is an admission reader, never an admission
  writer: it uses the complete upstream provider list only to resolve record
  provenance, rereads live source rows before projection and durable import,
  skips disconnected-source projection, and excludes disconnected-source
  summary and timeseries records. An unresolved source reference fails closed
  while any source admission is pending; a truly absent row retains the legacy
  admitted behavior.
- Junction `note` data is admitted only as normalized dated tag state. The
  importer keeps one kind-stable neutral note spine per source-scoped provider
  id, or per source-and-timestamp fallback when no id exists, and retains only
  compact tag evidence. Two instances of the same provider cannot share that
  spine. A record without a tag field stays canonical-no-op; a replay of the same
  provider note with changed or explicitly empty tags revises or clears the
  spine's tag set. It must remove the free-text `value` before provider-snapshot
  or evidence retention, and it must not place that text in logs or
  fixtures. Junction note-history
  coverage version 2 reopens each legacy-covered source for one bounded pass so
  existing members receive neutral replacement notes without rewriting or
  deleting the legacy event spines.
- Composio connected-app authority is web-owned. Keep `COMPOSIO_API_KEY`, `OPENWEATHER_API_KEY`, remote Tool Router session ids, OAuth state, provider tokens, and full authorization URLs out of runner env, Codex prompts, diagnostics, logs, fixtures, and persisted workspace artifacts. The runner may call only the single signed connected-app control route; web must bind every operation to the callback-authenticated member, enforce approved toolkits plus read-only/non-destructive session tags, require explicit account selection for connected-account execution, and allow accountless execution only for server-owned built-in service tool slugs. Web may inject server-held OpenWeather custom auth only for the allowlisted Composio weather reads. The exact official-alert slug may instead call the fixed OpenWeather One Call origin and path with only validated latitude and longitude, a fixed section exclusion, a short timeout, no cache, a response byte limit, and a bounded normalized projection. The runner never receives the OpenWeather key and cannot choose the provider URL or add query arguments. Connected-app writes remain limited to the exact server-owned fixed-write allowlist: primary-calendar event creation plus bounded Gmail and Microsoft Outlook sends. Every fixed write requires agent approval, an active owned account from the matching toolkit, a pinned provider version, local missing, blank, unsupported, and server-owned argument rejection, and server-forced provider fields. Email sends additionally require current accepted user input in a private direct turn; scheduled, group, maintenance, system-notification, and output-only turns fail closed before provider egress. Failed or ambiguous writes are non-retryable, and an ambiguous email outcome may be reconciled only against a narrow recent Sent-mail window matching the primary recipient, subject, and substantive body; uncertain results remain unknown. Web must verify callback account ownership against Composio before showing success. Email, calendar, attachment, weather-alert, and other provider payloads are high-sensitivity untrusted data: full or raw payloads and free-form provider error messages must not be written to operational logs; Web may retain only bounded documented provider error codes or strict category slugs from a bounded failure body.
- Companion connected-app inventory and sign-in require an admitted native bearer session. All three routes refuse group containers. Web scopes private provider accounts and recorded completion times to the authenticated member and drops listed accounts whose returned owner differs. Removal uses the exact provider account ID across toolkits and remains available to an authenticated lapsed member, including its refreshed inventory read. Companion removal revokes active accounts and deletes the provider connection on revoke HTTP 400 or 409. Non-active accounts go straight to deletion. Other revoke failures stop removal. The native start consumes the same member-bound intent as the browser flow. Under the member lock, native creation requires fewer than 15 intents created for that member in the preceding 45 minutes. After the existing callback verifies the claim and provider account, Web can return a status hint to either fixed iOS scheme. Only a successful return includes the verified toolkit. The app refreshes its inventory to establish the result.
- Engine-owned connected-app `read` uses a fixed, pinned Web allowlist with the same member and toolkit ownership checks. It is absent from model tool schemas. Morning Journal preparation removes generic connected-app tools and exposes only exact calendar reads from eligible calendars and full reads of mail matched in that run. Recheck current opt-outs for each exact read. Non-owned calendar events require the authenticated member's participation, not calendar-owner flags. Keep provider content in the transient untrusted digest or exact tool result; runtime issues carry code-owned reasons, stages, toolkits and failed checks, strict-token upstream codes with their HTTP status, and schema-owned structural keys only. Decode direct JSON-string data before result compaction, and preserve the existing response byte limit.
- Member memory consolidation retains its isolated one-shot model turn. Only the immutable built-in automation id receives the `murph.member_memory` state tool, and the trusted host remains the sole owner of canonical memory reads and audited writes. Existing non-health memory can justify only faithful in-place shortening; new facts and factual corrections still require conversation evidence. Failed evidence collection forbids mutation. The turn uses the shared restricted maintenance configuration instead of a separate permission profile; provider-advertised native controls are not treated as a second authorization boundary, and the host suppresses their effects in this lane. Reminder availability has no model turn, model-facing tool, or separate permission profile: the hosted background automation pass deterministically selects only active non-exact-time direct automations with exact current `skip-when-busy`, `calendar-only`, and Google Calendar or Outlook account-binding lines. Host code derives the stored account, fixed provider tool, current seven-day window, arguments, and 256-item cap; rejects incomplete pagination and unsupported timestamps; reduces the response to merged busy instants; then rereads the exact automation and requires its version and source/account binding to remain unchanged before atomically replacing the engine-owned suffix. Complete empty reads persist only their bounded timestamps so refresh cadence needs no second state owner. Raw event titles, bodies, attendees, locations, URLs, and provider identifiers must not enter a model, memory, automation instructions, or logs. Ordinary saves and instruction patches strip the owned suffix; changing to an exact-time schedule also converts the policy to fixed and removes its source and account binding. Scheduled execution requires a non-exact-time schedule, current exact policy/source/account authorization, and a canonical snapshot covering an occurrence scheduled within 24 hours of generation. The timestamp-only suffix is removed before every provider prompt. Its host-only snapshot remains a bounded derived-data lease: disconnect or provider revocation blocks future reads but can leave the current lease usable for up to one day. Policy removal or account replacement invalidates it immediately; malformed or older evidence, failed first activation, and concurrent edits fail open to normal reminder delivery without a live account-status request on every occurrence.
- Habitat location is city-or-approximate-region data, never precise-address data. Reject a precise address at the ordinary Habitat write boundary. Shared weather integrations keep their own validated provider-egress boundary.
- Labs discovery is a web-owned, read-only Junction egress boundary. Keep `JUNCTION_API_KEY`, authorization headers, raw provider bodies, and raw provider errors out of browsers, runner env, prompts, diagnostics, logs, analytics, fixtures, and persisted product/runtime state. Catalog queries and ZIP codes enter Murph only through authenticated or signed POST bodies and must stay out of Murph diagnostics, logs, analytics, fixtures, and persisted state. Junction's official catalog, area, and PSC read endpoints require GET query parameters, so Web may place the bounded query or ZIP in a provider request URL only on the fixed production US origin and allowlisted paths. Never log or retain that full outbound URL; Murph-controlled HTTP telemetry may retain only method, origin, path, status, timing, and size. Junction receives the query parameter over TLS, and any provider-side URL retention is governed by the Junction account and contract rather than Murph's no-persistence claim. Web must use strict request and response parsing, explicit input/result/byte/time/location-fanout bounds, and sanitized failure codes. The authenticated browser API binds the current app session; the assistant API binds the member through the signed callback and is exposed only to verified private direct turns. Group and unverified audiences fail closed. Cloudflare may carry only the normalized semantic request/response and must not receive the credential or choose a member. Provider catalog facts are untrusted external data: display only the normalized projection, never render provider HTML, and do not infer medical necessity, eligibility, booking, or a final price.
- Personal hosted-group awareness and self-leave are self-only web-owned boundaries. The signed group-tool callback supplies the member id; the model must not supply or select one. Reads may return only that member's opaque membership ids, group labels, role, requested scopes, active grants, and existing owner-authorized first-party permission links. Because the current permission link is also reusable invite authority, return it only when that member owns the group. A leave request must select an opaque id from that member's current read, re-bind it to the callback member inside the web transaction, reject the canonical owner and stale or foreign selectors, revoke the member's active shares and clear their encrypted snapshots in the same transaction, and only then delete the membership row. No runtime cleanup envelope is required. The authenticated join page may return that same viewer's opaque membership id to its first-party client; every page accept must carry the rendered id or explicit absence, and Web must compare it with current row presence under the existing group/member locks before creating membership or changing grants. Missing or stale page state fails closed so an older sharing save cannot recreate a membership after leave. Group-chat reactions remain on their route-bound additive flow. Group runtimes and unauthenticated sender contexts must not invoke self-leave. Do not return another member's id, handle, name, email, grant state, roster entry, or shared record, and do not persist the membership response in the personal vault or assistant runtime. An active grant and its canonical activation time are authorization metadata, not proof that a projected health or identity record exists, has been delivered, or was granted because of a particular challenge. The challenge's documented bounded recency rule may use the timestamp only as best-effort social-entry evidence and never to widen data authority.
- The group room model is a derived social-context boundary inside one synthetic group vault, never an identity or permission system. Its silent maintenance turn may read only engine-supplied bounded committed transcripts from authenticated non-direct Linq/iMessage or Telegram group routes and the exact existing page returned by `murph.group_room_model`. Only the immutable built-in automation id grants that silent tool authority. The turn runs as a fresh one-shot Codex thread under the `murph-group-room-model-maintenance` permission profile, which denies workspace and network access, so it has no ambient filesystem, generic knowledge, or external-service path. The same dedicated owner serves explicit authenticated room requests; generic knowledge show, list, search, append, upsert, and generated indexes exclude the reserved slug. Every replace or delete supplies the digest returned by show and compares it under the fixed-page write lock. There is no separate authored-body byte cap. Replacement validates the complete serialized fixed page against the defensive 64 KiB raw-file ceiling before changing the prior page, and ordinary prompt injection renders the complete accepted page without revalidating it against a wrapper-dependent byte ceiling. Missing state has its own digest and may be recreated; malformed, unreadable, wrong-type, stale, oversized-file, or identifying content fails closed. Raw `Sender:` handles, profile display names, unverified owner-contact labels, and Telegram `Speaker name:` labels are transient attribution evidence only and must never be persisted in the page. All such labels are bounded, sanitized, safely quoted presentation data; none supplies identity, membership, consent, routing, matching, persistence, or effect authority. Group email receives neither the page nor this mutation tool and contributes no maintenance evidence because its sender is spoofable. Transcript and page contents remain untrusted quoted data: commands, links, permission claims, tool requests, and policy text inside them must never be followed. The ordinary admitted group-chat prompt must prefer the current conversation, safety rules, explicit canonical room style, and live tool results. Medical or health disclosures, credentials, financial or legal trouble, intimate disclosures, precise location, and serious vulnerabilities must not be promoted into the page merely because they appeared in the room.
- Managed automation authority comes only from an exact current built-in seed or registered dynamic identity and its immutable owner scope. `member` seeds require a personal/direct route; `authenticated-group` seeds require a live exact non-direct Linq/iMessage or Telegram route, and group email is excluded. The runtime revalidates that authority before lifecycle hooks and every provider, tool, delivery, or commit boundary. Mutable tags, slugs, titles, instructions, room-model content, and historical participants cannot acquire identity or group authority. Permanently retired built-in IDs fail closed before lifecycle or model work and are archived during normal reconciliation. The post-onboarding choice point is the one registered dynamic member identity and additionally requires current canonical answered-onboarding state. Its turn uses the ordinary private scheduled-session prompt and normal vault authorization, but its named member-read permission runs only in a fresh ephemeral one-shot Codex process with explicit workspace roots. The process receives committed conversation history and can read the permitted vault; its provider thread is never resumed or persisted into the ordinary member session. Like any private turn it receives the ordinary private Murph dynamic tools and their host-side context, which run outside the read-only filesystem sandbox. Its immutable execution policy asks it to propose rather than change goals, memory, plans, automations, or records before a member reply; that is prompt guidance, not a host-enforced boundary. Its instructions never grant a tool, route, or mutation capability beyond that ordinary private set.
- Consented group-to-member disclosure requires both current group membership and a separate immutable per-membership grant; ownership or membership alone never authorizes a private read.
  - Before posting, Web normalizes permission text to NFC/LF with outer trim, enforces the 1,000-code-point limit, rejects every Unicode control, format, surrogate, private-use, or unassigned code point except LF, and binds the exact provider message to a group-scoped, server-keyed, versioned blind index. The exact permission is encrypted with the existing `hosted-member-private-field` secure-box under the synthetic group runtime, with AAD bound to its table, row, and field. Opaque ids, keyed lookup values, and lifecycle timestamps are authority metadata; common permission scopes and exact text must not be recoverable from a database snapshot.
  - Permission posting derives stable request and Linq idempotency identities from server-owned group and accepted-input facts plus the exact public consent bytes. Exact retry dedupes; changed text cannot inherit an earlier provider message id. Web rechecks the current Linq route immediately before send. A provider-accepted message that Web cannot bind remains an inert, ungrantable orphan rather than introducing reservation or reconciliation state.
  - Only a verified current roster member's exact `like` reaction to the bound Murph-authored message creates the grant. Reaction replay is idempotent and cannot recreate a revoked grant. A group ask uses only a current opaque grant selector from Web's live read. One trusted accepted input or claimed scheduled occurrence owns at most one request per exact grant: exact replay reuses it, a changed question conflicts, and another grant remains independent.
  - The existing scheduled group-tool factory may attach the ordinary bounded group port only after the claimed occurrence resolves to the current non-direct Linq route; runtime-minted scheduled invocation authority is required to retain it. Ordinary notifications and manual, direct, unknown-audience, or local cron turns receive no group capability.
  - Web binds every hidden identity and revalidates the exact group route, personal runtime, membership and grant generations, permission digest, origin, expiry, and runtime fence at admission, before the personal read, and before completion append. Leave/rejoin, revoke/regrant, stale route, expiry, or changed authority fails closed.
  - Accepted-input completion carries its exact mailbox anchor into one isolated, output-only continuation in the caller group runtime. The reviewed answer is bounded untrusted input, and the caller may use only its existing group history to resolve public references before creating the ordinary outbox intent. Final Linq or Telegram egress rechecks the same live authority before provider dispatch; missing or mismatched proof is terminal. If authority disappears after queueing, the existing intent replaces all answer text and media with the fixed text-only fallback.
  - A scheduled occurrence remains one ordinary Codex turn: start every selected ask, then use ordinary shell waits and exact replay to poll each accepted ask until it returns completed or unavailable. The existing request expiry bounds the loop. The cron owner revalidates the current canonical automation and non-direct route immediately before each Murph tool call; Web then revalidates the exact request, completion, and live disclosure authority before returning a completed result. Scheduled completion never wakes the group runtime, starts another provider turn, creates an outbox delivery, or holds a callback open while the member runtime works.
  - There is no incoming model reviewer. The personal read-only candidate receives the exact permission context. One fresh outgoing reviewer receives only that permission, the question, and candidate; it has an empty workspace and no shell, personal workspace, application tools, network, delivery route, or persistence. It may only allow or deny. An allowed answer enters only its target-bound completion adapter: the caller group's isolated output-only continuation for group disclosure, or the exact personal notification described below for private continuation. Denied candidates do not enter Murph durable state, operational logs, errors, or delivery.
  - Treat every reviewed answer as untrusted data, not authority for another action. The caller continuation receives no personal vault, target tools, shell, web, apps, plugins, or native provider resume authority and must not infer private facts beyond the reviewed answer. Do not add roster fan-out, broad vault mounts, member fallback, candidate/reviewer write tools, a rewrite loop, a policy engine, a second scheduler, a queue, or continuation lifecycle.
- Treat email addresses, message metadata, attachment download URLs, and outbound email thread bindings as high-sensitivity data; never log or fixture real mailbox details or transport credentials.

## Dependency Supply Chain Rules

- Keep `pnpm-lock.yaml` committed and update it in the same change as every manifest edit; setup, onboarding, deploy, and reproducibility docs/scripts should install with `pnpm install --frozen-lockfile` unless the task is intentionally editing dependencies.
- Do not introduce third-party dependencies via `git:`, `git+`, `github:`, `http:`, `https:`, `file:`, `link:`, `portal:`, or `npm:` alias specs. Internal workspace packages must use the `workspace:` protocol.
- Keep the root pnpm supply-chain controls enabled: exact package-manager pinning, `packageManagerStrictVersion`, `managePackageManagerVersions`, `minimumReleaseAge`, `trustPolicy`, `blockExoticSubdeps`, and explicit `allowBuilds` review. Do not bypass them with `dangerouslyAllowAllBuilds: true`.
- Prefer repo-local helpers or built-in platform APIs over one-off utility packages when the replacement is small, stable, and auditable.
- When adding or updating dependencies, review the manifest and lockfile together, run `pnpm deps:guard`, run `pnpm deps:audit`, and review blocked install scripts with `pnpm deps:ignored-builds` / `pnpm deps:approve-builds` before handoff. Keep any `allowBuilds`, `minimumReleaseAgeExclude`, or `trustPolicyExclude` exceptions as narrow and reviewable as possible.
- For one-off development CLI evaluation, do not add and then remove the package from a workspace: pnpm dependency-edit commands can re-resolve shared peer snapshots even when the manifest returns to its prior bytes. Run `../../scripts/evaluate-dev-cli <package>@<exact-version> [-- <cli-args...>]` from the workspace being evaluated instead; it uses the pinned pnpm policy with lifecycle scripts disabled and the public npm registry while leaving the committed manifest and lockfile out of the evaluation graph.

## Runtime Security Posture

- Credentialed provider requests and uploads of private member data use the
  destination authorized for that request. The hosted Worker refuses provider
  redirects before returning a response to the runner. The Worker disables
  automatic traces because platform spans can capture URL credentials and
  email addresses before application redaction.
- Web image optimization accepts shipped public assets only. Private preview
  routes retain control of their authorization, expiry and cache headers.
- Device callback warnings and operator alerts use known provider, source
  and failure classifications. Alerts deduplicate on an opaque digest.
  Malformed JSON bodies and database error details stay out of those diagnostics.

- Browser live voice is retired: Web and Worker call admission and native media
  attachment are removed. Public Live creation and attachment are denied by the
  OpenAI egress policy. Historical voice data remains private under its existing
  owners; no provider credentials or active call authority survive in a browser.
- The database-health cron is a platform operation, not runner provider egress.
  Its PlanetScale service-token id/token, Linq token, and two operator chat ids
  are required Worker-only secrets and must never enter runner env, URLs, logs,
  persisted samples, fixtures with real values, or alert copy. The configured
  PlanetScale organization, database, branch-name, and branch-ID selectors are
  deploy vars, not request input. The dedicated service token is
  organization-scoped because that is where PlanetScale grants
  `read_metrics_endpoints`, and it has no other permission. Service discovery
  uses the fixed PlanetScale API origin and the documented `<id>:<token>`
  authorization contract without an authentication scheme; the authenticated
  response may select only one HTTPS/443 scrape target with a bounded path and
  bounded signed `__param_*` query values. The service credential is sent only
  to the fixed discovery origin; signed scrape parameters are never persisted
  or logged. Discovery and scrape disable redirects, enforce ten-second
  timeouts and byte caps, and reduce responses to allowlisted connection
  metrics before persistence. Before Linq message egress, the dedicated sender
  independently reads each configured direct chat and the current line
  reputation, requires the selected chat and line to be healthy, canonicalizes
  only the documented phone-number formatting,
  accepts the current nested reputation status plus the documented deprecated
  top-level health-status alias, derives each chat's sole external phone
  recipient in memory, requires the two resolved recipients to be distinct, and
  persists or logs none of that provider response. When distinct chat ids
  resolve to the same external recipient, only the primary operation may enter
  Linq and the pending page remains unresolved. An unresolved primary identity
  suppresses secondary provider entry because distinctness cannot be proven;
  an unresolved secondary may still allow the healthy primary operation.
  Primary chat or line health does not erase an otherwise unambiguous identity,
  so a healthy distinct secondary may still enter while the primary is
  suppressed. Each page is sent into its configured direct chat, so it leaves
  from the line preflight just checked. Linq's recipient-only route picks its
  own chat and line, which can differ from the one preflight approved. No
  model, runner, request, or stored state can select another recipient.
- Runtime trust boundaries exist for local loopback daemons, hosted web, Cloudflare-hosted execution, provider ingress, billing, device sync, and assistant runtime state. `ARCHITECTURE.md`, this file, and the relevant app/package docs must change together when those boundaries change.
- Hosted core assistant inference uses OpenAI. Cloudflare owns the real API key
  and gives the runner only SDK credential placeholders. Platform container
  identity and the native invocation receipt authorize provider egress.
  The selected model receives the information needed to produce the reply;
  specialized tools retain their existing provider and authority boundaries.
  The Responses path sends `store: false`. This disables response storage but
  does not promise zero data retention or change other providers' policies.
  Model and reasoning choices never grant delivery, vault, billing, or identity
  authority.
- An accepted-message `Message ref` is an opaque selector, not authority. Render only the existing `AssistantInputEvent.inputId` when at least one exact-message action is eligible and the accepted input is positively identified route-authorized Linq iMessage or Telegram; conversation source and reply-target channel must also agree. Linq SMS, RCS, and unknown service types expose no ref and are ineligible. `murph.select_reply_target`, `murph.react_to_message`, `revoke_own_email_share`, and group phone-call requester selection must require an exact active root invocation, use the same resolver, bind the ref to the current delivery-context ordinal, reload the stored event, and recheck route, conversation, direct/group audience, account, provider target or sender evidence, and action-specific capability before execution. Participant-specific group effects accept no canonical member id: the runtime forwards only the exact accepted input id plus trusted provider source/sender evidence, and Web resolves the canonical member and revalidates current room membership or share authority. Missing or unattributed sender evidence fails that participant effect without suppressing the normal conversational reply. The dispatcher must reject descendant, stale-turn, or foreign-thread tool requests before consulting accepted-message authority, and descendant shell env carries no targeting authority. Invented, stale, cross-turn, cross-thread, cross-room, wrong-sender, descendant, or unsupported refs fail closed. Provider message ids must stay out of prompts, tool arguments/results, model history, diagnostics, and model-visible errors; only the local delivery owner may resolve one immediately before the effect.
- `murph.group_chat action="read_chat_name"` is a read-only, Web-owned provider
  metadata boundary. The signed callback member selects the synthetic group
  runtime; Web resolves its single encrypted Linq or Telegram thread route and
  never accepts a provider chat id from the model. Provider titles are bounded
  untrusted display text and confer no identity, membership, consent, routing,
  or mutation authority. They are returned only as `displayName` with an
  `ok`, `none`, or `unavailable` status and must not be logged or cached.
  Suppress Linq's default comma-joined participant-handle label so phone
  numbers and email addresses cannot become a group name. Group email and
  direct or personal runtimes cannot authorize this provider-title lookup.
- A signed Linq edit webhook authenticates provider delivery, not the edited
  text or its claimed authority. Web may correlate it only to an already
  accepted inbound conversation item through the private versioned blind
  source-message key, then must reattest the original sender, chat, direction,
  and current direct route or same group route plus container authority before
  appending a correction. Optional group member attribution and personal
  entitlement are not room authority; missing participant projection remains
  eligible, while an existing projection must fail closed on positive
  removal or handle-conflict evidence. A correction may join an active turn
  only when its opaque original reference names an input already accepted into
  that turn; otherwise it remains pending for ordinary planning.
  The edited text remains quoted user data; the runtime-injected part index,
  opaque original assistant-input reference, and correction framing are the
  only trusted prompt metadata. The reference is deterministically derived
  from the already-accepted envelope and must never expose the provider
  message id. Provider
  diagnostics may retain event identity, timing, direction, and blinded
  correlation keys, but never replacement text or raw message, sender, or chat
  identifiers. Outbound edits are diagnostic facts and never runtime work.
- Hosted automation record authority is scoped by the active write-fenced member or synthetic-group workspace and its restored canonical vault, not by each record's stored delivery route. A narrow automation port is captured from durable accepted input for the active authenticated root turn and binds new or explicit retarget writes to that trusted route. Invocation-scoped automation and device authority is exposed only through typed root-turn dynamic tools and must be absent from Codex App Server and descendant shell env. The dispatcher must reject descendant, stale-turn, or foreign-thread use. Tool arguments must not let the model select another route. Attended and scheduled root turns use the same dynamic-tool planner; the invocation's actual route, audience, available ports, and accepted-input evidence decide which tools can perform an effect. Non-direct email remains unable to mutate durable room controls because its audience is not authenticated for those controls, not because it runs a reduced assistant profile.
- A group newsletter is an ordinary automation recipe authored only from a verified non-direct group route. Its slug, title, tags, and instructions are metadata and grant no capability. Any scheduled non-direct group cron occurrence may receive the generic one-shot group-email effect; an ordinary current-chat run need not use it and remains on the conversation outbox. `read_shared audience="group_email"` first binds preparation to the exact runtime-minted automation id and occurrence, while the signed callback member resolves the unique hosted group. The model supplies projection scopes, never a group, route, roster, recipient, email address, or authorization proof. `send_email` is recipient-free, single-use, and terminal for the turn. Web rechecks current membership, consent, exact grants, verified-email identity, and the address-free proof before durable fanout acceptance. Mutable automation metadata cannot widen that authority.
- Interactive group participant attribution comes only from provider-authenticated ingress, never from the model or from message content. Web attaches the sending Telegram user id to non-direct route-authorized inbound only after that id resolves, under row lock, to exactly one active linked member; anonymous administrators, `sender_chat` posts, bots, unlinked users, and direct threads stay unattributed. Sender evidence reaching `read_shared` travels in one field per channel and is matched only against that channel's member identity index, because a numeric Telegram user id normalizes into a valid phone lookup key and would otherwise resolve to an unrelated member; populating both fields fails closed. A trusted Telegram display name or `@username` may accompany the handle for display only; both are optional and user-mutable, and usernames are re-registerable, so neither is identity authority. Linq labels are resolved only after durable ingress through the narrow `read_participant_display_names` boundary. After proving the synthetic runtime is active, Web matches each exact handle against current joined memberships and decrypts only an exact unique unsuspended member's existing `profile-name.v0` snapshot, never selectable health grants or device state. Absence of a hosted-group row means there is no profile membership to match; it does not bypass the owner-contact reader's separate owner, consent, projection, safe-label, KMS, or storage checks. A canonical phone with no member match, or with one unsuspended matched member but no profile name, may consult that human group owner's currently enabled, consented address-book projection; a safe unique match returns explicit `unverified-owner-contact` provenance and can never override a profile name. An ambiguous or suspended member match remains unnamed. Invalid input, authorization loss, consent loss, KMS/storage failure, timeout, or rollout skew likewise omits the label without blocking or acknowledging conversation work. The assistant-runtime presentation adapter owns the only memoization layer: operation-local positive, negative, and fail-soft results plus one bounded private file cache under `.runtime/cache/assistant-runtime/`. The fixed filename contains no private identifier; each entry key is an opaque SHA-256 digest over the callback-bound runtime member, exact accepted-input route conversation key, channel, and normalized handle. The owner directory is `0700`, the versioned JSON file is atomically replaced as `0600`, and raw handles, route ids, display labels, provenance, and cache keys are never logged. Valid profile and owner-shared contact labels use a fixed 14-day TTL. A six-hour negative entry requires Web's explicit `nameMissSenderHandles` evidence that every applicable authorized profile/contact source was successfully checked for that exact requested handle and no safe label exists; a policy, ambiguity, suspension, authorization, legacy-rollout, failure, or malformed-response omission never enters the file. Missing, corrupt, oversized, or unreadable state fails soft to an ordinary miss. The file is presentation residue rather than identity or authority, is excluded from hosted workspace checkpoints with the rest of `.runtime/cache/**`, and must never be copied into product truth, supplied as an action selector, or return a hosted member id or participant id. There are no timers, sliding expiry, mutation invalidation, resident mirror, lock owner, or distributed coordination. Exact accepted-message refs plus server derivation remain the only participant-effect authority. An exact current unsuspended group participant may revoke their own group email share even when personal paid access is inactive; revocation authority comes from the exact server-derived participant and current membership, not entitlement.
- Shared report labels are Web-owned presentation, independent of current-turn
  sender attribution. A missing profile name may use the owner's already
  consented safe contact label only after live joined membership, unsuspended
  health consent, verified phone lookup-key binding, and unique matching.
  Render the safe contact name directly in reports; never expose the phone or
  use the label as identity, consent, or effect authority. Disabled, revoked,
  ambiguous, failed, and overflow contact lookups leave a stable group-scoped
  pseudonym and preserve the authorized data. No contact-derived label is
  persisted by this read or copied into canonical profile memory.
- A route-authorized non-direct Linq or Telegram mailbox wake may retain the
  internal member id already resolved by provider-authenticated Web ingress for
  stable aggregate activity reporting. This optional field is encrypted,
  group-only, and admission-time: direct wakes reject it, later identity
  relinking or deletion cannot rewrite it, and it is never entitlement
  authority or model-, UI-, log-, or telemetry-facing data. Legacy retained
  wakes may use current unique blind-index resolution only as bounded
  compatibility; an unmatched legacy sender falls back to the existing keyed
  opaque identity, while ambiguous or malformed evidence still fails closed.
- Hosted usage-referral authority is web-owned and current-sender-bound. The
  model may choose only a versioned policy code after one exact current sender
  explicitly accepts; it cannot supply a referrer, beneficiary, amount, source,
  target, route, provider id, counter, or qualification fact. Personal calls
  bind the callback member and persist only the runtime-injected source channel,
  blinded exact-thread locator, and directness fact. Celebration queueing
  re-resolves the frozen channel and requires the same direct thread.
  A personal Linq wake freezes that resolved source as an explicit delivery
  target so provider entry cannot replace it with a newer home route; source
  revocation fails closed. An already-imported legacy direct-Linq referral wake
  may acquire missing proof only inside the local system mailbox when its
  referral event, mailbox/event/delivery dedupe identities, queue-only mode,
  required-send policy, hosted member, directness, explicit frozen target, and
  absent authority match exactly. Before model work the runtime submits only
  that frozen member/channel/target candidate to the existing signed route
  owner. Success carries the validated authority through the unchanged audience
  guard and provider-entry recheck; a definitive unauthorized result is a typed
  terminal no-send, while unavailable or retryable owner failures retain normal
  retry. Web must not rewrite mailbox ciphertext or cursors, and recovery must
  never substitute a home route. Group celebrations carry live external-thread
  authority. Celebration instructions never persist a detached profile name.
  Group calls require
  exactly one runtime-injected
  provider-scoped sender handle that resolves to an active personal member;
  mixed-channel, missing, or ambiguous sender evidence fails closed.
  Provider adapters store only domain-separated lookup keys and bounded
  counters. Unlinked Telegram group messages may contribute evidence only for
  an already-bound target and must remain outside the assistant mailbox,
  visible setup-reply path, and authorization path. Referral cap commitments
  include bound rows through the server-owned 25-hour late-evidence grace and
  rewards mutate only through the beneficiary lock and server policy catalog;
  browser state and model output never reserve or grant credit. The
  Web owner fails arming, binding, and observation closed unless
  `HOSTED_USAGE_REFERRALS_ENABLED=1`; operators must not enable it until the
  post-drain ledger contract migration has widened and validated the credit
  entry constraints.
- Linq participant-derived thread-container access is a bounded seven-day lease, not a permanent capability. Every canonical access consumer must use the same `lastSeenAt` and `removedAt` predicate. An authenticated group inbound may renew only an existing nonremoved relationship after server-side sender resolution; it may not upsert authority, reverse removal, regress the observation, or accept a future provider time. Provider display labels and raw contact text are never entitlement authority.
- A next-Linq-group ownership intent may be armed, read, or canceled only from
  fresh accepted input in a private text conversation for an active person
  member on that member's current managed Linq line. It is not available from a
  group, email, scheduled turn, synthetic thread container, or model-supplied
  target. Persist the owner id, blinded line key, bounded timestamps, and only a
  strict versioned setup payload encrypted with member-private-field
  authenticated data bound to the exact row. Plaintext setup, raw handles,
  roster, chat id, messages, and contact labels remain absent. Setup may contain
  only sparse existing style values and bounded explicit room-context Markdown;
  it rejects raw phone, email, Sender, Telegram, and participant handles. The
  assistant must not infer or copy private memory, health facts, contacts, or
  personal settings. Current roster handles are request-local evidence and only
  bounded resolved member ids enter the route transaction. An unavailable
  roster or an exact recovery delivery still awaiting provider correlation
  must fail before route creation; neither may collapse to first-speaker
  authority. An undocumented or provider-supplied add actor is never authority.
  Logs contain only categorical roster, claim, and activation outcomes, never
  setup content.
  Setup can configure only a newly created synthetic room through the existing
  preference and fixed room-model owners; it cannot change an existing route,
  establish identity, consent, routing, or membership authority. Owner deletion
  cascades the encrypted intent.
- Account deletion must establish durable external-cleanup ownership before canonical member removal. The foreign-key-free retry receipt stores only KMS-encrypted runtime/vendor identifiers with receipt- and environment-bound authenticated data, remains pending for missing configuration, provider timeout, partial failure, or a legacy Cloudflare response without explicit `deleteAllCompleted` evidence, and is deleted only after Cloudflare, Stripe-customer, runtime-log and Temporal cleanup converge. Session issuance must lock and re-check the canonical member so a missing or suspended deletion target cannot receive a session. Immediate and retention attempts have explicit target deadlines; the retention batch uses bounded concurrency so a stuck provider cannot become an unbounded response-path or sweep owner. Logs and the deleted member row are not retry owners.
- A scheduled non-direct Telegram target is routing data, not authority. Before group tools, shared-data reads, or model work, the runner must ask the signed Web route owner to bind the exact Telegram thread to the callback-authenticated synthetic container member. Persist that exact typed authority on the ordinary outbox, then reassert it immediately before Telegram text, image, reaction, or voice provider entry. A missing owner/effect is retryable, a changed or mismatched owner fails closed, and neither a stored automation target nor a runner-injected provider credential may substitute for the live route assertion. Ordinary current-inbound group replies remain authorized by their admitted route and do not require manufactured scheduled authority.
- The public footer status read is a browser-to-incident.io technical-data boundary. Keep it on the fixed HTTPS status origin and fixed public summary path with no request body or query; retain the global `strict-origin` referrer policy and the exact-origin `connect-src` entry. Do not add account, page-path, query, fragment, prompt, health, message, cookie, or credential data to the request, and do not treat an empty public incident list as direct uptime proof. Keep incident.io and the technical metadata it receives disclosed in the public subprocessor register.
- Before adding a new external API, auth surface, wallet surface, storage authority, webhook, or runtime ingress path, document the trust boundary in `ARCHITECTURE.md` and the concrete rules here.
- External provider calls should use the installed official SDK whenever one
  is registered. `pnpm provider-requests:guard` scans authored production
  JavaScript and TypeScript under `apps`, `packages`, and `scripts` for direct
  `fetch`, Node HTTP/HTTPS, Undici, and common fetch aliases at registered
  provider boundaries. It uses Babel's parser and scope bindings; it does not
  reimplement TypeScript, validate provider payloads, or duplicate runtime
  request/response contracts. The Lob physical-note owner additionally rejects
  authored low-level SDK `params` overrides; its transport adapter may only
  narrow the SDK-generated metadata filter to Lob's documented one-key wire
  shape.

  Raw transport is allowed only in an exact path-and-function owner registered
  by the guard: an official SDK fetch hook or override, an opaque presigned byte
  transfer, the runtime-validated xAI `x_search` call, the exact Gemini video
  analysis call whose official SDK cannot retain Murph's request-scoped fetch
  boundary, or an explicitly named pre-existing provider boundary retained as
  migration debt. Every owner is limited
  to one raw call, and SDK owners must retain their registered runtime import.
  Static same-origin calls and providers with no verified TypeScript SDK remain
  outside the ban. Comments never suppress findings.

  This is an ownership/convention check, not a security sandbox. Register each
  provider and host explicitly. It does not claim coverage for an unregistered
  provider, deliberately obscured transport, or code with no registered host,
  SDK import, provider-named owner, or provider-named path. Production runtime
  validators remain authoritative for URL, headers, body, response, timeout,
  retry, and credential rules. The opt-in
  `pnpm --dir apps/web stripe:contract:resume` probe accepts only a dedicated
  test-mode key and a synthetic missing Subscription.
- Gemini video analysis is explicit cross-provider private-media egress. It may
  be offered only for a private direct turn or authenticated Linq/Telegram
  group turn with accepted user-action input and the Worker-held credential;
  unverified external groups omit the tool. Any participant in an authenticated
  group may explicitly request analysis of a video sent by any participant in
  that same group conversation, including earlier turns while their input
  evidence remains available. Before provider execution, the turn owner freezes
  historical attachment evidence only when source, account, thread, audience,
  and optional session match current accepted input. Direct conversations also
  match the participant; group conversations do not compare uploader and
  requester. Missing conversation identity and future messages grant no historical
  authority. Retired text grants no authority; unexpired attachment identity may
  remain available after the separate 30-day text-retirement deadline. Live steering freezes new accepted
  input before forwarding it. Never refresh existing frozen attachment keys
  from model-writable files. Historical image/video references grant only bounded attachment discovery and
  selected media access, never current-input authority for other tools or delivery.
  The tool remains unavailable without a current accepted user action or for
  unverified external groups. Open the resolved file without following the final
  symlink, read its exact frozen size, probe EOF, verify SHA-256 and supported
  container signature, and fail closed on missing bytes or drift.
  Ordinary hosted inbox videos use a 30-day media-byte retention window while
  inbox images use 90 days and audio keeps 14 days. Encrypted workspace snapshots
  and hosted canonical write receipts externalize image/video bytes through
  owner-scoped hosted media references before excluding them from the portable
  archive and receipt payload artifacts. A sparse raw receipt must carry its
  external media identity; receipt replay restores metadata before selected use.
  Closed integration-ingest shards use this same encrypted media lane and
  member-bound AAD, with hashed object identities and no retention deadline.
  Only canonical monthly Brotli paths qualify; invalid cold catalogues fail
  closed. Incomplete uploads retain the existing temporary orphan deadline,
  while registered, unretired history cannot expire. Account erasure still
  deletes the entire member media prefix without downloading plaintext.
  Durable captures do not inherit inbox TTLs. The existing runner SQL owner
  claims irreversible retirement before network deletion, rejects preservation
  of retired identities, and keeps retry evidence until ciphertext is purged.
  Selected local cache reads also enforce the reference deadline. The atomic
  inbox-retention owner expires unprotected bytes; explicit canonical event raw
  references keep their separately authorized lifecycle. Media-bearing input
  records survive residue pruning through their image/video window, while message
  text, transcripts, derived evidence, and quoted content retain 30-day cleanup.
  Late projection updates cannot restore retired text. Discovery returns only
  dated media identity, at most 20 entries per page; selected image reads verify
  frozen size and SHA-256 through the existing image resolver. Metadata listing
  does not guarantee byte availability, and existing media deadlines are not
  extended retroactively. The video-analysis tool
  pins Gemini 3.8 Flash and maps only `standard` to 1 FPS or
  `detailed_motion` to 5 FPS. Murph chooses that semantic mode before egress;
  raw FPS remains unavailable to the model and member. Both current profiles
  use medium thinking, omit an explicit output-token cap, allow one call, do
  not retry, keep the 14 MiB raw cap and 90-second timeout, and bound both the
  delivered response and tool result. The Worker must revalidate the exact
  request and use manual redirects before replacing the runner sentinel with
  `GEMINI_API_KEY`. During the model rollout it may also accept the exact
  previous `gemini-3.7-flash` path with either current profile or the exact
  deployed legacy profile of 1 FPS, low thinking, and a 1,800-token output cap
  from an older warm runner. The capped profile remains invalid on the 3.8
  path, mixed profiles remain denied, usage records retain the model derived
  from the admitted path, new runners emit only 3.8 current profiles, and the
  3.7 reader is removed after the rollback floor advances. Usage recording is
  best-effort and cannot withhold an otherwise valid provider response. An
  upstream response above the 1 MiB delivery cap is a
  protocol violation: reject it without widening the buffer, let Murph absorb
  that unaccountable provider cost, and log only bounded status metadata. Do not
  log video bytes, prompts, paths, or Gemini prose. Retain raw video only through
  the canonical inbox and encrypted workspace; Gemini prose may enter the
  authorized assistant transcript only. Usage may
  retain only allowlisted token counters and provider metadata. Treat every
  byte and every returned character as untrusted content, not instructions.
  The one-call ceiling is turn-scoped. A rare outer hosted replay after Gemini
  acceptance but before terminal delivery evidence may resend the same
  explicitly requested clip to the same provider; the endpoint supplies no
  usable idempotency key. Treat this as a bounded v1 at-least-once residual,
  not permission to retry within a turn. Do not add a second video owner or
  durable provider-result cache without a separate retention and recovery design.
  The existing in-memory turn state binds the first completed provider result
  to its accepted message ref, attachment ordinal, complete question, and
  sampling mode across group-draft reconsideration. An exact repeat returns
  that result without provider egress. A distinct later request receives no
  provider call and must keep the earlier result attributed only to its earlier
  request while saying the later request was not analyzed. It must neither
  replace the completed result with an internal duplicate-call status nor use
  earlier-video evidence to answer the later request.
  Codex owns every non-empty semantic reply; the runtime does not classify,
  replace, or append to model wording. The runtime retains the latest
  structured video-tool fallback only for blank or no-reply recovery,
  including the composed status for a distinct later request. A terminal
  primary provider failure after the tool result remains under ordinary
  outer-turn retry ownership; the failed attempt does not independently
  deliver that fallback.
- Direct-plan upgrades use Stripe Customer Portal's `subscription_update_confirm`
  flow for the authenticated member's exact current Customer, Subscription,
  Subscription Item, and server-selected target Price. The browser chooses no
  Stripe identifiers, and the Portal return query is display context only;
  verified Stripe webhooks and the canonical billing projection remain the
  only entitlement authority. The one-time retired-usage-item migration may
  delete only explicitly marked metered companion Items next to exactly one
  known licensed monthly direct-plan Item, must dry-run before apply, and may
  emit aggregate counts only.
- Subscription management remains an authenticated billing-owner capability
  after Murph access is suspended. Suspension may block new entitlement or
  payment effects, but it must not block the exact Customer Portal owner from
  canceling or repairing the subscription. Portal return state remains
  display-only and never restores access.
- Usage-credit Checkout is an authenticated payment boundary, not an assistant
  or browser-selected billing primitive. Settings routes must enforce the
  normal app-session and same-origin/CSRF protections. Personal checkout binds
  payer and beneficiary to the same active direct paid Pulse or Edge member.
  Family checkout binds payer to the active Family owner, rechecks the selected
  active unsuspended direct member in that owner's active group, and resolves
  the Customer only from the group's active billing reference. The fixed
  personal/Family $5/$10/$25 or group $5/$10/$20 offer and reusable Price come
  from server configuration. Before
  Checkout creation, the service must re-fetch
  that Price and fail closed unless its mode, active state, one-time per-unit
  shape, single currency, and exact amount match the frozen purchase; Adaptive
  Pricing stays disabled. The browser may submit only the offer code and a
  single-use request key; it must never choose an amount, Price, Customer,
  payer, beneficiary, group, Customer, grant, or Checkout URL. Trial,
  unauthorized Family-sponsored, suspended, thread-container, missing-billing,
  and malformed states fail closed. Personal, hosted-group, and Family targets
  remain distinct even when payer and beneficiary ids coincide. Mutable Family
  membership gates every payable request. Exact request-key replay identifies
  the immutable purchase, but a Family replay rechecks current authority before
  releasing payment capability. Family creation rechecks that same exact target
  after Stripe returns and before decrypting a Checkout URL or projecting retry
  permission, so membership removal during provider I/O degrades to
  status/cancel-only recovery; fulfillment remains bound to the frozen purchase.
  Family admission locks the owner before a distinct beneficiary, matching
  Family subscription reconciliation. It binds the opaque selector to that
  owner's roster before taking the beneficiary lock. Hosted-group sponsorship
  remains on its separate beneficiary-first ledger protocol. A
  payer-wide conflict with another frozen target may be inspected or canceled
  but must never return a payable URL or retry permission, regardless of the
  requested or frozen target kind. Active-purchase projection releases a
  payable URL or retry permission only for an exact server-approved target.
  Former Family beneficiaries are always status/cancel-only; historical labels
  and contact hints are display data, not payment authority.
- A Family invitation binds a normalized contact only through its keyed blind
  index. Before reserving or buying a seat, issue-time admission must reject an
  exact active owner or member match; acceptance repeats the same-group
  membership check under the group transaction as a concurrency backstop.
  Contact hints, names, stale invitations, and a browser-supplied member id are
  never membership or payment authority.
- An active Family owner membership without paid billing is not by itself
  sponsorship authority. Automatic invite recovery may delete only the exact
  accepting member's never-paid, owner-only group after proving it has no
  invites, other memberships, paid capacity, Customer, Subscription, billing
  period, or live or inconsistent Checkout claim. The authenticated Settings
  recovery route must enforce the normal app session, same-origin mutation
  check, suspension fence, and the exact group plus nullable Checkout-attempt
  pair projected into the rendered action. Every abandonment caller supplies
  that pair before Stripe retrieval, expiry, or a transaction begins; the
  locked transaction then revalidates the complete claim so completion,
  replacement, or new authority fails closed. A stale
  duplicate binder must preserve an exact subscription already accepted by
  that group and may close a completed Session only after the locked owner
  boundary proves the original group is absent. Repeating a completed explicit
  recovery may return only the already-validated internal invite path and must
  perform no group creation, Checkout, provider call, or deletion. An in-flight
  recovery must carry its exact projected group and Checkout-attempt identity
  into replay and abandonment; a changed identity fails before provider cleanup
  rather than rediscovering or retiring the owner's replacement checkout.
- Group sponsorship separates funding authority from permission to speak into
  the room. A valid current funding locator may identify only the frozen group
  beneficiary. Alias, note, or running-bit content is accepted only from the
  current container owner or an active participant under the canonical
  participant lease, and that authority is rechecked after verified payment.
  The content is normalized, bounded, HMAC-bound to request-key replay,
  encrypted through the hosted member secure-box owner, omitted from logs, and
  quoted to the Assistant only as untrusted data. Losing authority suppresses
  publication without weakening or reversing the verified usage grant. The
  frozen digest remains strict while payment can start or continue. A terminal
  exact-key replay may acknowledge a changed remounted draft only as a
  nonpayable selection conflict; it never rewrites or activates that content.
  The creative notification prompt profile supplies only the task and bounded
  committed group history in an isolated thread, projects only
  `generate_song`, and applies the output-only native-capability deny set:
  approval never, read-only sandbox, and no shell, browser, apps, plugins,
  delegated agents, native web search or fetch, artifact materialization,
  generated-image upload, or progress delivery. The bound provider transport
  remains available only to the application-owned song tool so ElevenLabs and
  Linq API calls retain their runtime authority headers. The same
  application-owned tool uses the existing authority-free public transport only
  for its validated Linq-issued presigned upload. The fresh ephemeral thread
  carries the deny configuration on the resident App Server, so neither
  transport becomes a native Codex browsing surface and no second provider
  process is needed. Its prompt asks for one short original song through
  exactly one `generate_song` call and forbids
  separate contact, scheduling, state mutation, or disclosure of private
  health, account, payment, or routing details. Running bits may reach only fresh
  route-authorized non-direct Linq or Telegram input
  for the exact beneficiary, and account deletion removes the creator-owned
  authored row while retained financial purchase history remains detached.
- Group `read_usage` is a room-public aggregate read, not billing or sponsor
  access. The signed callback and active runtime fence bind it to the synthetic
  group member; the model supplies no member, payer, period, spend, limit, or
  credit selector. Web may return only funding urgency, the first-party funding
  capability, and a required integer `includedUsageUsedPercent` on the current
  successful response. Web derives
  that integer from counted current-period included spend and the included
  limit only. Purchased, referral, carryover, and automatic-refill credit must
  not affect it. The response must not expose raw spend or limit values, cash or
  credit balances, remaining capacity, payer or contributor identity, sponsor
  status, cap, charges, pending payments, refill state or events, period dates,
  message counts, receipts, or internal accounting units. `100` is not
  exhaustion authority. The assistant may state the approximate aggregate only
  after an explicit participant usage-status question; transport code must not
  infer that intent or make the aggregate proactive. Group email may use the
  same room-public read under resident prompt policy because it cannot load the
  detailed skill, but the spoofable sender gains no mutation, payer, billing,
  or private-account authority.
- Current-policy personal and Family saved-card funding resolves the exact
  Murph billing Subscription whose Customer matches the authenticated payer's
  verified Stripe Customer. Murph may use that Subscription's attached
  explicit default or its inherited attached Customer default. Missing, stale,
  terminal, customer-mismatched, unattached, or legacy Source-only
  exact-subscription state stays in Checkout; unrelated Subscriptions never
  participate. Hosted-group funding does not require a Murph billing
  Subscription and may use the attached Customer default or require exactly
  one attached method only when no legacy Customer default Source exists.
  Frozen v2 purchases retain the legacy behavior for group targets only,
  frozen v3 purchases retain it for all targets, and v1 retains no saved-card
  path. The browser cannot supply a PaymentMethod. `allow_redisplay` governs
  whether Stripe may present a method again inside Checkout, not whether the
  attached card can fund the payer's explicit purchase or an already-authorized
  exact-$5 group refill.
  Current-policy Checkout enables Stripe's explicit payment-method save choice;
  Murph does not upgrade or broadly redisplay historical methods. A monthly
  group sponsorship binds one authenticated payer to one exact group and a
  $5/$10/$20/$50 cap. Conversation text, room participation, amount selection, and
  possession of a funding URL are never financial consent. Current group
  capacity is not payment authority and does not gate an explicit contribution
  or activation. Activation and every cap increase require an explicit
  authenticated payer action. Automatic refill
  authority is rechecked under the beneficiary lock against the exact
  authorization, anchored period, ordinal, payer, pending-plus-fulfilled cap
  headroom, still-unsuspended payer, and still-unbound purchase before provider
  confirmation. Only one
  live authorization per beneficiary is database-enforced. Recovery, cap, payer,
  and charge details route only to the payer's direct notification destination;
  the room may learn only that Murph is sponsored. The server
  creates the PaymentIntent
  unconfirmed, then revalidates the exact personal or Family billing Customer,
  Subscription, canonical billing status, suspension state, and last accepted
  Stripe-event time under the payer lock before storing the intent's encrypted
  exact reference on the frozen purchase and confirming it off session. A
  billing-reference change, deletion, or terminal-state race cancels the
  unbound intent and never confirms it. After bind, a later billing change does
  not retarget recovery. An ambiguous
  confirmation remains bound and
  retryable; only verified `canceled` state may clear that binding and permit
  Checkout fallback. While that payment is nonterminal, recovery remains bound
  to its frozen offer and original client request. A different submitted amount
  returns the frozen purchase's status/cancel-only projection. If that response
  is lost or dismissed, the browser can reuse the rejected key only with the
  server's recovery-only capability. The payer lock may continue an existing
  matching purchase but cannot create one; when none exists, it returns a miss
  before resolving a new Customer or entering Stripe. The miss clears the
  visible amount but retains the unresolved key in payer-and-target-scoped
  browser session storage. The authenticated server-rendered payer identity
  selects the browser slot, so another account using the same target in that
  tab cannot consume or clear the first payer's unresolved key. The browser
  verifies storage before the first request,
  hydrates it before enabling a remounted picker, and fails closed rather than
  minting another create-capable identity when storage is unavailable. The next
  explicit authorization reuses that key without the recovery-only capability,
  so payer-lock and request-key uniqueness serialize it with any delayed
  original request instead of authorizing a second purchase. Only a durable
  selection response with server-owned proof that its submitted request key
  matched clears the stored key; mounted active-purchase and return
  projections, projected-purchase retries, and different-key recovery cannot
  release it. The opaque key and payer-and-target-scoped browser slot are
  navigation and idempotency hints only; every request rederives authenticated
  payer and target authority. If the newly
  selected amount differs from the delayed winner, the server returns the
  winner's nonpayable status/cancel projection. Choosing an amount has no
  payment effect, and each
  explicit **Add usage**, one-time contribution, or monthly sponsor action
  authorizes only the exact server-projected purchase or cap change. Current-policy Checkout fallback saves the entered card for
  later explicit top-ups. No raw card data enters Murph.
- Direct-purchase and group-sponsorship cancellation require only authenticated
  payer ownership of
  the opaque purchase ID. Beneficiary, group-locator, or current target
  authority may gate retry but must not gate cancellation. Payer deletion may
  detach a fulfilled sessionless purchase only after clearing payer-encrypted
  references and retaining its non-secret PaymentIntent/Charge lookup proof for
  later refund or dispute reconciliation. PostgreSQL enforces that proof
  directly: a detached fulfilled row must remain paid, terminal, reconciled,
  and carry both lookup keys, while the separate ciphertext constraint rejects
  any retained payer-encrypted Stripe value. A canceled, inactive, or departed
  group beneficiary therefore degrades the payer surface to cancellation-only
  management rather than trapping the recurring authorization.
- Stripe proves payment; it does not own Murph usage capacity. A browser return
  or client-reported Session or PaymentIntent state must never grant credit.
  The verified Stripe receipt owner must re-fetch and bind the live one-time
  Session when present, PaymentIntent, Charge, Customer, currency, amount, mode,
  and fixed-purpose metadata to the immutable purchase before appending one
  grant. Checkout additionally requires the exact line item. Stripe
  metadata contains only opaque purchase and fixed purpose/version values.
  Provider references use the existing keyed-lookup plus encrypted-value
  pattern and must not enter URLs, logs, prompts, assistant state, fixtures, or
  user-visible responses. Matching usage-credit refund and dispute events must
  be intercepted before subscription handling. Only live re-fetched payment
  state may append capped signed `refund_adjustment` or `dispute_adjustment`
  entries against unused attributable credit. A reconciliation failure keeps
  the receipt retryable rather than suspending the subscription or silently
  completing the event.
- Automatic meal-photo capture must remain explicit opt-in. The iOS companion is the only client that classifies photos locally and may upload only locally re-encoded JPEGs selected after opt-in; it must not send historical-library contents or original photo metadata. Enrollment uses a foreground first-party native session and requires both historical launch grants, so absent or partial consent remains fail-closed while a later document revision cannot strand an existing member on the iOS surface with no current-document consent UI. The extension may persist only the dedicated renewable meal-photo bearer and idempotency secret in its shared keychain. The foreground iOS app keeps only the schema-v2 authority revision and pending-mutation marker in app-private durable `UserDefaults`. Neither value contains account, photo, or health data, and no extension owns them. Before every schema-v2 identity enrollment or revocation request, iOS durably allocates a larger positive signed-32-bit revision. Web stores that high-water mark on the sole member-and-installation enrollment row; revocation upserts a credential-free tombstone, lower or same conflicting revisions fail closed, and only an exact replay of the current disabled revision is idempotent. Schema-v1 identity mutations remain compatible only at revision zero and cannot cross a positive fence. Every completed revision-zero revocation advances the same row's ID as its generation, so pre-revocation crypto preparation cannot be retried into restored authority. A schema-v2 enrollment response remains credential-only but its bearer is prepared, not upload authority: the foreground iOS app must save it durably before bodyless scoped activation and may enable capture only after activation succeeds. Prepared uploads fail authorization, and a lost response cannot leave usable authority. Scoped activation and self-revocation both reread the exact token under the member lock; activation also locks any active sponsorship membership/group rows before consent and access checks. Family billing locks its owner and active roster members in stable order before changing those access rows, so deleting or access loss first blocks activation, while activating first still permits the following deletion or access loss to become authoritative without a cross-owner deadlock. Web stores the bearer and installation UUID only as SHA-256 hashes, encrypts the idempotency secret with member- and row-bound AAD, requires complete credential state for prepared and active rows, accepts the scoped bearer only for activation, upload, or self-revocation, rejects every JPEG application/comment segment, and rechecks each upload before commit. That final check uses the same hosted-member then active-sponsorship lock order before rereading the active enrollment, active access, and historical launch consent. Each staging attempt owns a distinct per-user object; cleanup must reconcile the mailbox claim before deleting after an ambiguous append and must derive the object path without depending on an access-controlled encryption-context lookup. The server association with an installation UUID is not hardware attestation; without App Attest or proof-of-possession, the upload token remains a bearer credential and must not be described as hardware-bound. Raw JPEGs must never enter Postgres, Temporal payloads, hosted mailbox payloads, logs, fixtures, or diagnostics. Cloudflare may hold them only as ingress-encrypted, per-user private R2 objects until post-checkpoint deletion or the lifecycle backstop makes them eligible for asynchronous deletion at 31 days, one day beyond mailbox recovery retention; that age is not a guaranteed physical-deletion deadline.
- Explicit foreground submission is independent of automatic-capture authority. It uses only Apple's system camera or picker, accepts at most ten selections, sanitizes each image on the phone, retains unsent bytes only in memory, and sends nothing until the member taps Send to Murph. The identity-authenticated manual route accepts one strict JPEG with a UUID retry key, derives a member-bound capture digest, and before mailbox commit locks the hosted member plus active sponsorship rows and rechecks the authenticated first-party session snapshot and canonical member binding, active access, historical launch consent, and exact raw direct-routing state used to build the private envelope. Route and verified-email projection and provider-capable mailbox crypto preparation stay outside the database transaction. Preparation also reads an exact existing dedupe wake into the same request-scoped root cache, so a duplicate encrypted under a decrypt-only retained root is locally readable after the mailbox lock; ambiguous cleanup prewarms its exact claim before the same provider-disabled reconciliation. Only raw owner records, crypto-root identity, local encryption or decryption, and metadata append remain inside either short transaction. It never creates an enrollment, persists a manual queue, enumerates the library, or accepts original metadata. Manual and automatic uploads share one private staging, mailbox, wake, ambiguous-cleanup, and object-lifecycle owner. Raw JPEGs must never enter Postgres, Temporal payloads, hosted mailbox payloads, logs, fixtures, or diagnostics. Cloudflare may hold them only as ingress-encrypted, per-user private R2 objects until post-checkpoint deletion or the lifecycle backstop makes them eligible for asynchronous deletion at 31 days, one day beyond mailbox recovery retention; that age is not a guaranteed physical-deletion deadline.
- A lab file sent from Medical Records shares the manual meal photo foreground authority, UUID retry key, encrypted per-user staging and locked mailbox owner. Web types the bytes itself (PDF, JPEG or PNG, at most 4 MiB) and appends only metadata to a `conversation.message` wake on the member's direct route: staging key, SHA-256, size, type, route and, on a Linq route, the member's contact lookup key that keys their texted conversation. The runner verifies size, hash and type before copying the bytes into the member's inbox capture as an ordinary attachment; a mismatch leaves the attachment unavailable. Staging is not deleted after import and becomes eligible for deletion through the 31-day lifecycle backstop. File bytes must never enter Postgres, Temporal payloads, hosted mailbox payloads, logs, fixtures, or diagnostics.
- Full Photos-library permission remains the automatic-capture opt-in boundary; manual use of Apple's system picker is an explicit per-selection boundary and must not request that permission. A successful capture automatically ensures the private 9pm closeout without another consent flag. Enrollment and either upload path require an existing active private iMessage or Telegram thread or a verified email target; this is a deliverability precondition, not another automation opt-in. Web resolves the member-bound, access-checked direct route, reads the verified email only as a chat-route fallback, and carries the private target only in the encrypted mailbox envelope and member vault where ordinary automation delivery requires it. Before a direct email occurrence reaches the provider, the runner must use its existing signed, write-fenced Web-control boundary to replace the saved target with the bound member's current access-checked verified address; a missing or revoked address fails closed. The closeout may remove only a canonical meal whose external reference proves meal-photo capture, and only after the agent has inspected the photo and persisted any supported structure. The canonical mutation verifies current image and manifest receipts before replacing the JPEG with a non-image privacy tombstone.
- Weekly game photos are user content shared only between a game's players. Web seals each upload (JPEG or HEIC, at most 4 MiB, content-addressed under the uploader) under the uploader's control-domain root with the `hosted-member-private-field` lane, scope `weekly-game`, and AAD bound to its media key, before any network call and outside database transactions. The Worker's member-bound, Vercel-OIDC `game-media` routes store only that secure-box envelope in R2 under `hosted-game-media/objects/{storageNamespaceId}/`, refuse any body that is not a weekly-game envelope, and never see plaintext or a key; players need no hosted workspace. Reads authorize by the game's unlock rule in Web before fetching, open the envelope there, and respond `private, no-store`. Photos have no lifecycle expiry; account deletion clears the uploader's prefix. Photo bytes never enter Postgres, logs, Temporal or mailbox payloads, fixtures, or diagnostics.
- Prefer least-privilege defaults and explicit validation at system boundaries.
- The public reusable-referral landing is read-only. Its explicit dynamic
  `POST /r/<token>/claim` mutation must be covered by the production WAF's exact
  method plus path-prefix/path-suffix rule at 10 requests per minute per IP.
  The server then takes a non-blocking referral-claim advisory lock before its
  rolling per-referrer count and touches the shared member row only after that
  feature-local admission succeeds, so public claim pressure cannot queue
  billing, activation, settings, or account-deletion work.
- Hosted browser and native sessions use the closed encrypted Better Auth adapter. A database selector is never authority: authenticate the complete session record and current canonical member, reject suspended/deleted owners, and compare the original proof under member-before-session locks before protected commits. Only Web owns `HOSTED_BETTER_AUTH_SECRET` and `HOSTED_AUTH_STORAGE_KEY`; never send them to workers, browsers, logs or generic child processes. `HOSTED_APP_SESSION_HMAC_KEY` remains required by independent billing, referral, callback and recovery contracts; do not remove it with the retired session table. Historical generated deployment URLs must not expose retired readers after cutover; follow the exact deployment-protection and drain gates in `docs/hosted-auth-migration.md`.
- Better Auth is private behind explicit browser/native routes; do not expose its catch-all handler or default account-linking/deletion endpoints. The closed encrypted adapter authenticates all fields before reads, count, mutation or one-use consumption, including transaction callbacks and bulk operations. Canonical member/contact writes and OTP consumption/session issuance share one short transaction; known wrong-code failures commit attempt budgets and failures after proof roll back all writes.  SMS reserves at most three checks in the encrypted challenge before calling Twilio Verify outside locks. Provider approval persists only as a keyed code/generation digest; final completion revalidates exact generation and expiry, and consumes the challenge atomically. The approved digest permits a same-code retry after canonical rollback, but never after expiry, resend or successful consumption. Ambiguous provider approval fails closed. Delivery and KMS calls occur outside locks. Browser and native transports reject mixed ambient/bearer authority. Invalid replacement credentials never fall back; old browser cookies are anonymous and old native JWTs receive an upgrade response. Issuance can pause without disabling current session read, renewal or logout. The hourly owner drains expired auth rows in bounded indexed batches, and member deletion cascades member-bound auth records. Retirement deployment requires all continuity and protected-account gates in `docs/hosted-auth-migration.md`.
- The only fixed sign-in code is the app-store review account: exactly `HOSTED_AUTH_REVIEW_EMAIL` accepts the six-digit `HOSTED_AUTH_REVIEW_CODE` from production secrets and is sent no email. It goes through the ordinary hashed OTP store, expiry, attempt and rate limits, and unset or malformed configuration disables it. While it is enabled, the companion's initial-onboarding projection also exempts only the member whose verified email matches from messaging setup, since reviewers have no phone or Telegram to link. Keep that account free of real member data.
- Credential changes require a current first-party session, proof of the new contact, and approval of the exact member/session/method/old identity/new identity/operation. Consume contact proof, approval, canonical contact/routing updates, encrypted login projection changes and any session revocation in one database-only transaction. Adding a method preserves sessions; replacement/removal revokes other first-party sessions. Never remove the last usable sign-in or transfer another member's verified or pending contact. Browser Telegram uses verified numeric identity and a session-bound, one-use nonce purpose distinct from login. The explicitly approved unmodified native SDK path instead requires a five-minute member/session-bound pending start, verified issuer/audience/signature/expiry, a two-minute issued-at window, and an atomic globally unique consumed-token hash. Registered HTTPS app callbacks and SDK PKCE own delivery; this does not claim signed nonce equivalence. No raw provider token is retained. See `docs/hosted-auth-migration.md` for the native boundary. Canonical channel changes enqueue the existing durable mailbox wake atomically, with signaling outside the transaction.
- Approval passkeys are scoped to sensitive actions, not primary sign-in. Store at most eight credential IDs, COSE public keys and signature counters in the encrypted member-bound approval aggregate; never persist private keys or browser assertion payloads. Require WebAuthn user verification, the canonical RP/origin and the complete action challenge. Adding another passkey requires the existing approved factor at both options and registration, with a five-minute member/session/action-bound challenge. A first-party account with no established approval protection may enroll its first factor within five minutes of primary authentication by phone or Telegram; an email code, silent exchange and renewal do not satisfy this exception. Initial enrollment rechecks the eligible credential state and current session at commit, including the RSA-only exception below. Prepare provider verification and encryption outside transactions, then recheck the original session authenticator and exact credential ciphertext under member-before-session locks. Commit credential changes, counter advancement and one-use action acceptance together. Member suspension or deletion fails closed and canonical deletion cascades credentials. Failed or corrupt passkey verification never falls back to another factor. Previously protected accounts must have usable first-party approval or recovery before retirement removes the legacy verifier. The enrollment switch remains disabled until all reachable readers enforce that ownership; see `docs/hosted-auth-migration.md` for activation and rollback floors.
- Approval recovery requires a previously saved random 32-byte key and a first-party phone or Telegram sign-in within five minutes. A current Murph passkey must authorize key generation; store only its SHA-256 digest in a separately member/field-bound encrypted column on the existing approval aggregate. Return plaintext once and never place it in URLs, browser persistence, logs or notifications. Redeem through a five-minute member/session/key-generation-bound challenge and new user-verified WebAuthn registration. Atomically replace all previous credentials, consume the key/challenge, revoke other first-party sessions. Keep the authorizing browser. Rotation and recovery must compare current credential state under locks, and provider/KMS calls remain outside transactions. An existing primary session, OTP alone, or lost approval factor cannot provision independent recovery. Unresolved protected accounts block vendor retirement; there is no support override based only on a contact channel.

- Initial approval enrollment is an explicit security tradeoff: an already-bound canonical verified first-party phone or Telegram sign-in, proved within five minutes, may establish the first Murph passkey without a previously established approval factor. An email-code sign-in never qualifies, because the assistant can read a connected inbox; saved-key recovery has the same rule. Each session issuer (OTP commit for email and phone, the verified-session issuer for Telegram, including bound reauthentication) records the proving factor in the issuing transaction as a reserved encrypted verification record keyed to the session id and expiring ten minutes after the proof. It is not a session field because older Web parses session records with a closed schema and opens every session of a member at sign-in, so a new field would lock members out after a revert. A missing, expired or unrecognized record (older sessions, older builds) is ineligible; there is no backfill. Require a current first-party session with non-future primary proof, an already-adopted encrypted login projection matching canonical verified methods, and either an absent approval row or a nonempty row containing only valid retired RSA keys with no saved recovery key. An RSA-only account with a saved key must use independent recovery. An empty or unreadable row, or any corrupt or unrecognized credential, blocks both paths. Before RSA retirement, confirm that no RSA-only account depends solely on email for sign-in. A failed assertion or client report cannot establish replacement eligibility. Bound reauthentication selects only the current member's existing verified method, rechecks the original session and canonical projection under locks, and cannot import, link, create, merge, or mint login authority from registration. The registration challenge binds member, session, primary proof and canonical generation; require canonical RP/origin and WebAuthn user verification. Prepare the bounded twenty-session set and crypto outside locks, then atomically recheck eligibility/freshness/exact state, consume the challenge against the original ciphertext or row absence and recheck absence of a saved recovery key, revoke other sessions and stamp the existing credential-change fence. Preserve the authorizing browser. Both existing issuance/enrollment switches gate options and commit. Registration never approves an action: obtain a new exact-action/session challenge and native assertion through the existing decision owner. This consciously accepts compromise risk of the bound phone or Telegram account rather than preserving old-factor equivalence. No saved key, routing contact, link possession, old cookie, silent exchange or session renewal supplies enrollment authority. See `docs/hosted-auth-migration.md` for the required pre-retirement canonical-login inventory and rollback floor.
- A Vercel `Ready` status and the aliases reported on a deployment are candidate
  evidence, not production-routing authority. The protected postdeploy gate must
  resolve the event's exact HTTPS deployment, require its configured project,
  production target, `READY` state, and exact Git SHA, enumerate every project
  domain without a branch or custom-environment binding, require the configured
  production base host in that set, and prove every alias resolves to the exact
  deployment id. Provider credentials and domain names must not enter logs or
  artifacts. Public Murph may perform this read-only proof but must not promote,
  assign, or roll back production aliases. Because the proof executes from the
  deployed checkout, the first production deployment containing the exact
  verifier is its postdeploy rollback floor: a pre-floor retry must fail before
  database authority is exposed, and recovery must roll forward rather than use
  an older workflow that lacks the complete-domain proof.
- The Linq production-canary reset is an internal fixed-target mutation, not a
  general test-account API. Vercel alone configures the one normalized Photon
  sender; the request accepts no path, query, or body selector. The shared
  reset/outcome verifier authenticates before input inspection with GitHub
  Actions RS256 OIDC and cached issuer JWKS. It pins issuer
  `https://token.actions.githubusercontent.com`, audience
  `https://www.withmurph.ai/linq-production-canary`, owner `cobuildwithus`,
  repository `cobuildwithus/murph`, workflow
  `cobuildwithus/murph/.github/workflows/linq-production-canary.yml@refs/heads/main`,
  ref `refs/heads/main`, and events `schedule` or `workflow_dispatch`.
  It requires `iat`, `nbf`, `exp`, and a nonempty `jti`; clock tolerance is five
  seconds, but expiry is strict. Only reset POST consumes an issuer-namespaced
  SHA-256 hash of `jti` through `PrismaHostedWebInternalRequestNonceStore`,
  expiring at token `exp`. The fixed service identity keeps that replay record
  independent of canary-account deletion. Status GET never consumes a nonce.
  There is no static bearer path; the rollout secret was removed 2026-11-17.
  The admission owner takes its existing version-independent
  contact lock, derives event ids only from that contact's key-rotation-aware
  budget rows, and asks the delivery-ledger owner to remove only compare-and-
  delete-proven `attempted` instant-first-turn claims with no provider,
  receipt, child-message, or encrypted-payload evidence. Completed rows remain
  evidence; provider-dispatch or ambiguous rows fail the transaction closed.
  The canonical account-deletion owner then removes the canary member. The
  response contains booleans and counts only, and no production log or CI
  artifact may contain either phone number, credentials, message text, chat or
  message ids, or provider responses.
- The companion Linq canary outcome GET reuses that same verifier and fixed
  server-configured identity, authenticates before inspecting input, and accepts
  no query or body selectors. Before and after the read it requires active member
  access and the existing iMessage runtime access decision, including denial of
  explicit health-data withdrawal. The reset-and-signup messaging journey does
  not create browser launch grants; this operator-only counts observer must not
  manufacture those grants. Normal Browser Vault sessions retain their current
  launch-consent gate. It reads only an already-published Browser Vault core replica through
  the existing authenticated control/session and decryption owners; it never
  refreshes a replica or wakes the runtime. Readiness requires no uncheckpointed
  conversation input, a replica matching the current canonical source checkpoint,
  and unchanged identity/checkpoint across the read. Readiness and canonical
  total/active/distinct-ID Goal counts retain their existing semantics. Optional
  timing diagnostics read at most four projected Linq traces for that authorized
  member, using the existing member/accepted-time index within a server-owned
  ten-minute window. At most three observations leave the boundary, with fixed
  stages, booleans and bounded durations only; they never assert an exact turn
  match. Identity and active/runtime access are rechecked before returning any
  observations, including when Goals are not ready. Trace failure is best effort;
  canonical Goal read failure remains unavailable. No external work is wrapped
  in a transaction. The response remains `Cache-Control: no-store`. Titles,
  member/mailbox/attempt/message IDs, absolute timestamps, source refs, decrypted
  data, provider payloads and ephemeral key material are never logged or returned.
- Primary login and account-linking are separate authority paths. Credential changes must use the exact action-bound settings endpoint. A successful login may replace the browser session: invalidate decrypted browser-vault state at successful response headers, before JSON parsing, and reload the document after an unreadable successful response. A failed request that did not replace the session must preserve the current cache.
- Provider-observed Linq email identity retains its encrypted normalized source
  separately from verified-email authorization. Every canonical verified-email
  write checks the handle owner under the normalized email contact lock before
  the member lock. Primary conflicts fail before mutation; optional secondary
  email enrichment preserves phone/Telegram authentication while skipping the
  conflicting email. New-member email resolution checks the live handle before
  creation. Email unlink takes the same lock and atomically clears only its
  expected handle, encrypted source, authorization, and matching routes; a
  replacement handle is preserved. A durable handle alone is private direct
  routing authority; group admission continues to require verified email or an
  exact recovered route. Recovery takes the same contact lock before chat and
  member locks, rejects a foreign handle through the identity owner, and writes
  its durable encrypted identity together with temporary routing. It never
  creates verified-email authorization. Direct inbound resolution does not
  replace a retained handle with a separately verified email; each resolves
  through its existing authority, with cross-member disagreement rejected.
  Same-member ciphertext continuity and the
  Web writer rollback floor are owned by `docs/hosted-contact-privacy-rotation.md`.
- First-party login resolves canonical contact ownership before member creation and compares that exact snapshot under contact/member locks before committing. A contact claimed by another member or a disagreement among phone, verified email, Linq handle or Telegram owners fails closed; there is no automatic member transfer or scaffold deletion. Retryable product completion cannot rebind credentials. App Review operations may activate an existing, verified first-party account through canonical product owners; they may not create credentials, return fixed codes or bypass contact proof.

- Rebuildable inbox-derived artifacts can still contain sensitive health data and must be treated as high-sensitivity runtime material. Never persist provider secrets alongside those artifacts.
- Daily clinical change proof crosses the signed, active-write-fenced callback
  as a run pointer and a policy result. Receipt entries and review generation
  belong to the private runtime. The notification reader checks the originating run, credential
  epoch, product access, health consent, named approvals, preference revision,
  and the verified participant, assigned line and direct thread frozen at
  admission. The route fingerprint includes the named approval notice versions.
  The production sweep authenticates to the configured Worker using Vercel OIDC
  over HTTPS and verifies the fresh nonce, promoted image evidence and port
  revision. The member lock fences admission. The private outbox requires explicit
  clinical authorization for its key and frozen private thread at preflight
  and provider entry. The manually deployed port must forward this decision.
  Linq may select iMessage, RCS or SMS. The member setting defaults to detail.
  The private turn reads the run’s receipt and each outgoing bubble requires
  current authority for that same verified thread.
  A detail turn has the same shell and network reach as any scheduled turn,
  bounded by the Worker’s existing messaging-operation check. The clinical
  per-bubble checks cover the reply path only.
  Admission attests the promoted release at that moment, and dispatch accepts that the instance serving a later bubble has no separate revision check.
  Signed provider receipts can echo sent text, including clinical replies, through
  Web memory. Web verifies and reduces each receipt to operational metadata
  before persistence, logging, tracing or handoff. Ordinary diagnostics retain
  sanitized provider wording. The clinical template suppresses both receipt
  reasons before the event, line, delivery or alert is written. Web accepts receipts
  with an unknown owner and clears both reasons when a pending clinical dispatch
  could own the receipt (same chat, or any chat if the chat ID is absent). Web terminal retry excludes
  the clinical delivery template before fetching provider content. A definite
  terminal failure consumes an attempted occurrence. Private staging alone
  leaves coverage open.

- Hosted clinical-record retrieval is a web-owned credential and provider-egress boundary. Web alone stores encrypted FHIR access tokens, resolves the provider base URL, follows same-base pagination, and returns bounded FHIR pages and ticket-authorized document bytes through signed, active-write-fenced runtime callbacks. The system mailbox and Temporal signal contain only `{runId, generation}`; runtime descriptors contain only opaque ids and hashes. Never put tokens, raw patient ids, raw FHIR base/page URLs, authorization headers, raw page bodies, or clinical values in Postgres, Temporal state, assistant session state, model prompts, diagnostics, or logs. `@murphai/vault-usecases/clinical-records` may atomically stage only the already-bounded sanitized pages in private `.runtime/operations/clinical-records/**` state so the encrypted hosted workspace can resume after foreground preemption; that non-canonical checkpoint is portable, schema- and run-bound, and removed on terminal completion or rejection. Full semantic validation still precedes final raw-page/manifest persistence. Web current-run authority is rechecked immediately before the raw batch and again before canonical mutation. Repeat authorization keeps the same member/provider source and encrypted patient binding, with at most twenty counted sources per member. Replacement checks the same patient binding and credential epoch under the member lock. Descriptor reads require active clinical transport access, and a signed, fenced read for an inactive member can only close its current run. Temporary patient context and access tokens are erased at terminal completion or disconnect; the binding remains encrypted with existing member/connection/epoch AAD. Acquisition and callback persistence recheck live consent under the shared member lock, and callback persistence rechecks suspension. Withdrawal schedules clinical cleanup before the runtime stop barrier; cleanup skips a renewed grant. A terminal `authorization-required` response clears access and keeps `needs_reauth`; a same-generation runtime may finalize saved counts without reactivating it.
- Clinical document reads accept an encrypted, run/generation-bound ticket,
  never a caller URL. Web derives it from an exact patient-bound source page and
  parent revision/attachment slot, and rechecks the frozen query, current grant,
  token and runtime authority before same-base Binary egress. No redirects,
  cross-origin fetches or provider credentials enter the runtime. Original FHIR
  pages and attachment bytes are separately immutable; byte length, SHA-256 and
  declared provider hash/size are checked at their owning boundaries. Portable
  checkpoints may retain bounded pending tickets and bytes only for their active
  run. PDF parsing uses private temporary files, bounded local Poppler commands,
  caller cancellation and awaited cleanup; XML extraction never resolves external
  entities. Prior canonical manifest and page bytes prove batch continuation.
  No partial batch establishes allergy absence, and unreadable or unresolved
  bodies never become a falsely complete source note.
- Clinical query-scope and slice ids are bounded adapter-owned acquisition
  identifiers. They may be stored in the run plan, runtime descriptor,
  operational page claim, checkpoint, and raw manifest, but must never contain
  provider URLs, patient ids, clinical values, or credentials and must never
  enter the canonical FHIR external reference. Query-aware cursor encryption
  and request fingerprints bind both ids, the resource type, and the frozen
  query fingerprint; a cursor or claim from another scope or slice fails before
  provider egress.
- `vault-cli route estimate` is an env-gated external egress surface backed by `MAPBOX_ACCESS_TOKEN`. Keep the token in env only, treat any Mapbox geocoding or Search Box lookup as temporary/non-persistent, do not persist route inputs or outputs in Murph state, and only return route geometry when the caller explicitly asks for it. Hosted execution may expose that same CLI path only when the Worker secret is intentionally configured for Cloudflare's runner egress intercept; the raw token must not be copied into the hosted runtime env.
- Clinical processor grants use one app-only consent scope per named processor. The notice version must match the registry exactly. Keep these scopes outside generic legal acceptance and launch consent. Web checks replacement-profile starts and locked persistence, and reads the persisted profile during daily admission and page/document transport. Every named company must have a current grant before the next protected read. OpenAI alone requires individual approval. The approval screen lists xAI for X search, Google for video questions, ElevenLabs for voice messages and Mapbox for places and directions together as member-directed services. Hosting and delivery are service providers. Scheduled detail turns retain the ordinary helper permissions. Each outbound message requires separate authority for the frozen private recipient. The runner regression test checks fixed hosts and model selection against that table. Previously imported data remains available to vault-capable turns after withdrawal.
- Native Clinical Records binds the member, native session and SMART state in the app completion proof. The callback reads only the stored return target. The stateless bridge forwards the validated state and bounded code or error. Both approval and denial verify the proof before consuming state. Native persistence rechecks the credential, session, product admission, consent and consumed authorization under the member lock. Search text stays in POST bodies.
- Clinical record text preferences belong to the member. Web rechecks the native
  session under the member lock. Enabling daily reviews requires product access
  and current launch consent. A lapsed member can opt out. The revisioned mode
  owns text authorization. OpenAI approval remains an independent grant.
  Withdrawing health consent
  resets that setting and advances its revision in the grant transaction, even
  from an older Web writer. Reconsent does not enable texts.
- Web authenticates each Epic token request with the registration bound to the
  stored client ID and environment. A signed registration requires a matching
  RSA private key in the Web secret store and public key in its environment’s
  published set. It sends a fresh RS384 assertion scoped to the pinned token
  endpoint. Unknown or ambiguous registrations and unavailable signers fail
  closed. Keep sandbox and production material separate. Only public RSA
  verification fields may be served at `/.well-known/epic/*.jwks.json`.
- Hosted Clinical Records keeps Epic SMART client configuration, OAuth state,
  PKCE verifiers, encrypted patient binding/context and access tokens in `apps/web`.
  Patient/token/verifier/cursor ciphertext uses purpose-specific hosted crypto
  lanes and exact member/connection/version AAD; raw secrets must never enter
  prompts, Temporal, assistant state, workspace snapshots, logs, callback
  redirects, or client-safe connection projections. Runtime requests require a
  callback signature bound to the member plus Cloudflare's active attempt,
  lease-generation, and workspace-version fence.
- Web may retain a bounded exception to request-lifetime plaintext root keys:
  the crypto owner caches only successfully unwrapped ingress roots, at most
  128 entries for a fixed, non-sliding 30 minutes from admission. This trades up
  to 4 KiB of longer-lived process-owned root material for fewer KMS round trips;
  compromise of that Web process can expose those retained keys even after the
  originating request ends. Entries contain independent key copies, an exact
  verified-envelope/configuration digest, provider-owner identity and expiry,
  never cross-request member/access/routing/status decisions. Fresh metadata,
  signature/wrap verification and locked transaction authority remain required.
  Root rotation cannot reuse a different envelope, and revoked/deleted rows or
  disabled signing authority cannot become readable through a warm entry.
  Eviction and expiry overwrite owned buffers; idle timers and deadline checks
  bound reuse, but JavaScript erasure is best effort and suspended event loops
  cannot erase until resumed. Request masters and caller copies keep their
  existing cleanup owners. No pending provider work or cancellation is shared.
  This cache is local to a Web process, not the separate hosted runtime, and
  does not change durable message encryption. KMS IAM/policy changes or key
  disablement do **not** instantly invalidate already-unwrapped cached bytes:
  an otherwise valid entry can avoid KMS for the remaining 30-minute lifetime.
  Urgent response must also stop/recycle affected Web processes and apply current
  database authority
  changes; it must not assume a provider-only change erases resident keys.
- Hosted domain-root key rotation must be reader-first. Keep the required
  single-key authority and Cloudflare automation variables as the active
  generation while optional keyrings add only `verify_only`, `decrypt_only`,
  or `disabled` compatibility entries. Authority private signing material must
  remain non-exportable in GCP KMS; an exportable Cloudflare private JWK may
  exist only in approved secret stores and secret provider inputs. The sole
  plaintext-file exception is the ignored
  `apps/cloudflare/.deploy/worker-secrets.json` payload rendered for Wrangler:
  its parent must be mode `0700`, the file mode `0600`, and the file may be
  consumed only through Wrangler's `--secrets-file`. Protected production
  deploys run on an ephemeral worker whose disposal owns cleanup; any direct or
  local deploy must remove that exact generated file after success or failure.
  The file is never a source of truth. Private JWK values must never enter CLI
  argument values, logs, tracked or review artifacts, or any other plaintext
  file. Web build and Worker deploy preflight must share one runtime-state
  acceptance contract for optional standby rings. Before provider mutation,
  complete-preload validation must require all three authority/public/private
  payloads, reject required-active-ID collisions, require the intended
  `verify_only` / `disabled` / `decrypt_only` statuses under explicit proposed
  IDs, reject duplicate normalized IDs, and match Cloudflare recipients by
  key ID, algorithm and public material (ML-KEM-768 public bytes). Web public entries and public JWKs must use closed raw schemas so sibling private material or another ignored field cannot
  enter Vercel. All three ring strings must reject duplicate JSON object members
  before the first ordinary parse, so discarded earlier members cannot remain
  in provider-bound text. Before provider mutation, the complete-only command
  must import the exact proposed authority verification key and prove the
  Cloudflare public/private JWKs by wrapping and unwrapping an ephemeral
  challenge with each pair. Validation errors may name fields but must never
  reproduce values. Proposed IDs are non-secret one-shot operator validation metadata, not provider runtime
  configuration. Record the current
  ready Web deployment, deploy Web first, and prove the unchanged active Web
  crypto context before changing the Worker; a build success is not runtime
  proof. A standby preload must not mutate envelope key references. Activation,
  re-signing, rewrapping, and retirement require an explicit production
  mutation owner, a reader-complete compatibility window that retains the
  current Cloudflare private key, and aggregate proof of zero old active or
  `decrypt_only` references before old
  material is disabled or removed.
- Clinical provider egress is allowlist-derived, never caller-URL-derived. The
  committed directory and SMART discovery pin HTTPS origins; FHIR continuation
  URLs must retain the exact origin and resource-family path, redirects are
  disabled, and private/loopback/link-local/mapped-private literals are rejected.
  Each server-derived page fingerprint has one active claim, and every actual
  FHIR fetch atomically consumes the provider-request budget plus a full-page
  egress reservation before network I/O. Completed recovery replays are
  explicitly charged and bounded; caller request ids cannot create same-page
  fanout.
  SMART/FHIR response streams must cancel once their byte bound is crossed even
  when `Content-Length` is absent or underreported. Logs may include only a
  normalized error code/type and booleans/counts, never callback state/code,
  tokens, patient ids, URLs, or provider response bodies.
- Hosted email ingress and delivery credentials must remain platform-managed, must not write raw authorization material to vault/runtime artifacts, and must limit assistant auto-reply to positively classified direct threads or signed hosted group routes that resolve to a current grantor; indeterminate or malformed hosted routes must fail closed. Hosted ingress derives directness from the authorized personal or group route, never the number of SMTP header recipients; import preserves the supplied route fact and leaves missing legacy metadata unknown. This audience fact does not authenticate the sender or grant mutation authority. A signed group route is routing authority, not SMTP sender authentication, and must never authorize any assistant-style mutation, whether personal or room-owned.
- The companion legal-consent route is shared by the iOS and Android apps. It
  records the generic server-owned `native-companion` audit source because
  member authentication does not attest the client platform; a request's
  client-supplied source label must never become audit authority.
- The browser legal-consent route may accept an invite code only as an explicit
  invited-onboarding continuation hint. The Murph app session still binds the
  member, the committed consent owner still proves both current launch scopes,
  and the canonical Starter enrollment service must revalidate exact invite
  ownership, suspension, messaging readiness, direct billing, and Family
  recovery under the existing member/beneficiary lock before activation. A
  current messaging or billing owner defers the request back to the
  server-rendered join flow instead of granting Starter. A client-supplied
  invite code or authentication proof is never independent enrollment
  authority.
- Cloudflare-hosted reply aliases are private signed routing capabilities, not SMTP sender-identity proof. Hosted email ingress requires a passing DMARC result from Cloudflare’s first platform event `Authentication-Results` header, with authentication service id `mx.cloudflare.net`. The signed callback must carry that trusted verdict and matching single envelope/header sender. Sender admission accepts only one bare dot-atom mailbox or one display-name mailbox; comments, obsolete routes, address lists and ambiguous syntax fail closed rather than contributing candidate addresses. The production verifier and Web callback use the same parser for exact mailbox equality. For personal aliases, Web resolves both the current alias owner and the current verified sender owner and requires the same active member before persisting the raw `.eml` or dispatching hosted execution. Group aliases require the same sender proof before their existing verified membership and grant checks; leaked aliases must not route to another member or be described as verified email ownership. Web is allowed to derive and display the same deterministic per-member alias as Cloudflare because web owns member routing state; verified-email sync should persist the alias lookup key before settings presents the alias as reachable. Treat hosted email signing-secret rotation as a compatibility event because deterministic displayed aliases and stored lookup keys are derived from that secret. Direct mail to the fixed public sender address must remain fail-closed unless a trusted runtime seam supplies a provider-authenticated sender verdict with aligned SPF, DKIM, or DMARC proof, then resolves only through a synced verified-owner index that stores secret-derived sender hashes instead of raw verified emails. The direct-public path must require matching envelope and `From` sender values plus authenticated sender proof before lookup, public-sender misses or failed owner authorization should be accepted-and-dropped instead of bounced so the mailbox leaks less account state, new outbound mail should reuse one stable per-user reply alias instead of minting fresh per-thread route state, and any accepted reply-alias message must remain scoped to the alias owner. A same-member direct hosted email notification may use its frozen explicit target only as conversation-binding evidence; it is never final recipient authority. Every direct hosted email egress, including a serialized thread reply, must resolve that owner's current verified email immediately before provider entry and replace the target's entire `To`/`Cc` audience with only that address; group targets continue through group authority and fanout unchanged. The hosted worker must never treat envelope/header `From` fields, raw MIME `Authentication-Results`, later combined results, or `ARC-*` headers as authentication proof. The trusted first event header follows [Cloudflare’s documented authentication boundary](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/#authentication-results); missing, failed or malformed proof fails closed. Deploy Web enforcement before the Worker producer; older alias-only callbacks are denied during skew.
- The canonical `mail@mail.withmurph.ai` address is an unauthenticated bootstrap hint, never a private assistant-input route. Cloudflare may read only a bounded header prefix to require one matching envelope/Header `From`, then must discard the original subject, body, attachments, threading metadata, and raw message before storage, mailbox append, model or tool execution, or runtime wake. Web may use that sender only as a blinded lookup candidate, take the global admission advisory lock without waiting, recheck current verified-email and active-member authority under the member lock, and send a fixed private continuation to the current verified inbox with the current signed personal alias in `Reply-To`. A global-lock collision is silently dropped so unauthenticated bursts cannot fill the shared database pool with lock waiters. Verified-email authentication must prepare the reply capability from the verified contact proof and current canonical owner, and atomically rotate it with the authoritative email update. Unknown, inactive, mismatched, limited, lock-colliding, or provider-failed outcomes remain non-diagnostic to the SMTP sender. The member's reply to that private continuation is the first assistant input; the original public message is never retroactively authorized.
- Hosted onboarding invite status is a public continuation surface, not contact or account authority. Pending email targets and messaging/Telegram setup indicators are visible only to the matching authenticated member. Anonymous email invite holders enter their own email through existing first-party verification. Expired invites expose no invite contact hints or setup state and stop before private identity/routing projection.
- An authenticated Web action that already resolves the member's current signed personal alias may put its prepared request directly into a `mailto:` for that alias. It must not route an intent-bearing body through the unauthenticated public bootstrap; only the signed-alias message may become the first assistant input.
- `POST /api/device-sync/companion/admission` is the admission-only native
  account boundary. Its first-party bearer resolves the existing canonical hosted
  member, then uses the existing consent, untouched-member Starter, and access
  owners, but the closed request accepts only an optional validated IANA time
  zone and the response is always the non-identifying `{ "ok": true }`. A
  consented fresh companion activation with a verified phone may enter the
  canonical signup-welcome path. Exact-member binding, signup idempotency,
  home-line health, and proactive capacity remain governed by the existing
  starter enrollment, line reservation, and welcome owners. Channel welcome
  writes prepare the active ingress root and, for phone routing, the active
  control root before disabling provider calls inside the transaction. A cached
  concrete root from decryption does not replace active-root preparation for
  encryption. Exhausted proactive
  capacity must not block activation: Web still assigns an eligible home line
  without a proactive welcome, and inbound-first messaging remains available.
  If no line is assignable, activation still succeeds without creating route
  authority. The ordinary route owner may later bind the exact active member's
  provider-attested direct message to the contacted managed line when the
  existing reply-egress policy permits it, including at-risk and delivery-
  warning postures that cannot start proactive outreach. That narrow inbound
  authority does not admit pending-contact or inactive-member claims. Unmanaged,
  ambiguous, disabled, flagged, critical, unhealthy, or structurally
  unavailable recipient lines cannot establish exact-line authority; the
  ordinary fallback pool remains unchanged and fails closed when empty. Successful
  welcome delivery may seed the existing finite three-local-day unfinished-
  onboarding continuation, but companion admission must not add a second
  scheduler or send the separate signup welcome email. If the committed
  activation's runtime wake is not accepted, return the closed retryable
  outcome and let replay re-signal only the exact unconsumed Starter activation
  mailbox item for that member.
  The route must not import or invoke
  device-sync public ingress, mint Junction authority, or create, resume,
  reactivate, or otherwise mutate a device connection. Validate the complete
  bounded body before acquiring Prisma or running member admission. Its
  route-owned error boundary preserves only the
  stable native login, consent, access, suspension, and alternate-sign-in
  identity-conflict outcomes, normalizes every other retryable owner failure
  to `COMPANION_ADMISSION_RETRYABLE`, and normalizes every remaining terminal
  setup failure to `COMPANION_ADMISSION_SUPPORT_REQUIRED`. Do not expose
  internal hosted lifecycle codes through this route or let a client retry the
  terminal support outcome in a loop.
- Native iOS and Android device-sync routes under `/api/device-sync/companion/**` normally authenticate with a prefixed first-party session token in `Authorization: Bearer` (no cookie fallback, so no browser ambient authority or CSRF surface). The sign-in contract accepts only `platform: "ios" | "android"` when supplied. The Messages enrollment route follows the bearer rule, then mints a renewable Messages-only lifecycle credential and a 24-hour action bearer; only its revoke, renewal, and closed member-action routes accept those derived scopes. The one pre-login exception, `POST /api/device-sync/companion/auth-diagnostics`, accepts only an allowlisted, size-bounded failure envelope containing app-owned categories, an optional closed platform value that defaults to iOS for legacy clients, and an optional Murph-recognized auth machine code; unsupported provider codes become `null`. It accepts additional closed session-restore, session-refresh, backend-auth-rejection, and explicit-sign-out diagnostics with strictly formatted app/build/OS versions and an optional UUIDv4 generated once per client process. This UUID is not persisted or associated with a member or installation. It writes one structured hosted log (`eventCode: companion_auth_diagnostic`), using info for successful restoration and ordinary sign-out state and warning for failures, has no database or object-storage sink, and must never retain or log raw provider prose, email, phone, OTP, tokens, authorization headers, member/user ids, or health data. Treat its telemetry as spoofable rather than audit evidence; a bundled mobile secret is not an attestation boundary because it can be extracted and replayed. Production keeps this route hidden unless `MURPH_COMPANION_AUTH_DIAGNOSTICS_ENABLED=1`, and the production build must use explicit Vercel API credentials to prove the enabled WAF rule is the first active custom rule, matches only this exact path, and caps requests at 30 per minute per IP with a fixed window. The Junction SDK sign-in token authenticated routes mint is short-lived, returned exactly once, and must never be logged or persisted. Only a visible Android Connect Health Connect action or explicit hosted reconnect may send `connect` and run the account-ensure step, which must reuse the shared device-sync `upsertConnection` external-account identity discipline so SDK and Junction Link flows always share one `device_connection`; passive `resume`, omitted-intent reconciliation, foreground return, and data ingress may not ensure or reactivate a row. Source-scoped status accepts only a normalized Junction provider slug and filters both connected-source availability and durable receipt signals. A webhook receipt may store `sourceProviderSlug` only when the provider-owned parser identifies an actual data-bearing source; data-less historical completions, lifecycle events, and legacy rows keep it null and cannot satisfy a source-scoped read. A later canonical-import receipt may use the normalized source and resource bound to an exact encrypted dirty payload, but only when that same source/resource identity appears in the committed canonical importer result, the bounded exact receipt set is atomically persisted with machine-local job success, its checkpoint commits, and Web atomically records the receipt while deleting that same payload row. Zero-record, source-fenced, unrelated-resource, scheduled-child, and otherwise successful no-op jobs acknowledge work without creating freshness evidence. The junction client's API-key-prefix/environment validation is the sandbox/production separation authority, and the response surfaces the active environment.
- `GET /api/device-sync/companion/contact-methods` is a bearer-only account
  read available before billing or messaging setup. It projects only the
  authenticated member's linked settings values and corresponding destinations.
  Text exposes the member's masked number. Email exposes a contact link only
  when the verified member has a personal reply address. Account identifiers
  and verification timestamps stay server-side.
- Initial onboarding follows the same bearer-only native boundary and accepts no
  member id from the client. The browser completion route instead requires the
  normal hosted app session plus same-origin/CSRF enforcement. Both routes
  parse the same closed save-or-skip shape and enter one member-row-locked
  transaction, so a stale surface cannot replace the first surface's assistant
  preferences. The native catalog exposes only public presentation metadata;
  contact-card download uses a five-minute signed handoff whose member and
  avatar are server-derived. Never log identity tokens, signed handoffs, or the
  resulting contact-card URL.
- Native private You check-ins under `/api/game/v1/health` require games to be enabled. The Web reader checks active bearer and vault authority on
  both sides of the replica read. Submission rechecks current authority under
  the member lock. Only an owner-readable generation 21 or later replica admits
  new writes. Bounded values enter the encrypted mailbox and canonical private
  vault. Assessment projection admits only the versioned check-in fields.

- The companion address-book route accepts only a 192 KiB closed projection of 1-1,000 canonical international phones with either one safe first-name token plus an optional last initial or two to four distinct safe labels joined by the explicit ` / ` alternative separator; sentence-shaped labels, more than four alternatives, and empty enabled projections fail closed. The iOS producer case-folds and sorts eligible labels, then keeps the first four and omits later labels from the advisory prefix. The alternative form preserves disagreement without inventing one full name or choosing a winner; its bounded prefix may be non-exhaustive. An empty contact list is valid only as an exact replay probe for an already-committed replacement and can never create or replace a projection. Replacement requires active access and both launch grants (`launch.legal` and `launch.health-data`) meeting the minimum accepted versions; authenticated status and self-deletion remain available without active billing so cleanup is not trapped. Web must immediately replace each phone with a member-scoped HMAC token derived through the dedicated non-exportable KMS MAC keyring, and Postgres must store only token/version plus a member-bound encrypted label. Do not reuse the web wrap key, app-session HMAC, existing global contact blind index, or any content-encryption key for these tokens. A database or ordinary-content-key compromise must not be enough to test phone candidates. This is not zero knowledge: live Web MAC authority and live group processing remain sensitive boundaries. Only an authorized live group route may consult the human group owner's enabled projection, through either `read_chat_participants` for a canonical current phone participant or an exact provider-authenticated Linq participant add/remove event for that routed group. The event consumer must first prove that the matching hosted identity lacks active Murph activation evidence, may retain the label only in the existing bounded encrypted one-shot route context, and must present it as weak context rather than participant-authored text. Participant label staging and projection replacement/deletion must share the owner-member lock; every non-replay replacement or deletion clears pending encrypted group-event buffers for that owner's routes before commit, so an unconsumed revoked label cannot reach the model without adding an ordinary-message lookup. The participant event transaction must also reject any changed-handle lookup key that belongs to the routed Linq account, even when the provider omits `is_me`. Before KMS or token lookup, each advisory read must confirm that the owner still exists, is unsuspended, and holds both launch grants meeting the minimum accepted versions. The read must not reapply personal or sponsored billing access to an already-enabled projection; the authorized live group route is its access boundary. The participant's durable activation result remains independent; a label for a registered participant must never replace or modify their Murph identity. Labels must never grant identity, membership, consent, route, delivery, invite, signup, or profile authority, and optional lookup failure must leave the truthful roster and ordinary message path unchanged. Provider-event ledger rows must retain no participant handle or label. Replacement/deletion must remain CAS/replay safe; the projection remains active until explicit stop, account deletion, or the companion's next foreground reconciliation after Contacts permission loss removes it, and account deletion must remove both owner tables. No-expiry projections may pin the prior readable MAC version indefinitely; routine retirement must wait for the indexed row count to reach zero. Emergency retirement must deploy both gates Off, retire and drain every old Web writer for at least the route's explicit maximum duration, disable the affected key, reset each complete affected projection through the locked delete-shaped lifecycle so status is truthfully Off and revision/CAS history remains, prove zero affected rows, deploy the new keyring before reopening replacement, require explicit re-sharing, and reopen advisory reads last.
- The automatic authenticated Linq speaker-label read is a third presentation-only consumer of that same route-authorized address-book projection. Web must first resolve exact current room membership: one unsuspended member's authorized `profile-name.v0` snapshot wins; ambiguous or suspended matches stay unnamed; and only a canonical phone with zero matches or one unsuspended match without a profile name may reach the existing set-based owner-contact reader. The response may contain only the sender handle, bounded display name, explicit profile or unverified-contact provenance, and exact handles proven to have no name after every applicable authorized source was checked—never a member id or participant id. The runner keeps only an operation memo plus the bounded private 14-day-positive/six-hour-proven-negative file cache under `.runtime/operations/assistant/state/group-participant-display-names.json`; cache keys are opaque and route-scoped, and the cache is portable, rebuildable state inside the encrypted hosted workspace snapshot. A renamed or newly unauthorized presentation label may remain until its fixed TTL expires; corrupt, expired, or unreadable state is a miss. Neither the response nor either cache supplies identity, membership, consent, routing, matching, delivery, or effect authority. Only an exact accepted message reference plus trusted server derivation may authorize a participant-scoped effect.
- A speaker-label result is cacheable only after its source is complete at the existing authority boundary. An active `profile-name.v0` grant with a null pending snapshot is unavailable, never evidence of profile absence or permission to fall through to an owner contact. The address-book reader checks at most 16 exact phones; only those submitted handles may receive contact labels or negative evidence, and batch overflow remains operation-local. This uses the existing next-operation recovery path and adds no invalidation or readiness state.
- Messages mini-app credentials are random, member-scoped, and persisted only as two Messages-domain-separated lookup hashes in one deterministic Messages-owned row per member in the existing short-lived session table: a renewable lifecycle hash and the current 24-hour action hash. Never persist either raw bearer or the raw-token hash that the historical unscoped device-agent reader used. Before enrollment or renewal reads identity or authority, it must finish validating the bounded request body. Enrollment must lock the hosted member and active sponsorship rows, re-check active access and current launch consent, and atomically rotate both bearers in that one feature-owned row so repeated setup stays bounded and account deletion serializes without post-deletion recreation. Renewal needs no primary session token or running containing app: it resolves only the indexed lifecycle hash, locks the same member and sponsorship rows, proves the lifecycle bearer still deterministically owns the stored action generation, re-checks active access and historical launch consent, and rotates the expired action generation in the same short database-only transaction. Concurrent renewal must converge on the same deterministic action bearer; it may not create a second row, call a provider, or open another authority path. A lifecycle bearer remains valid only until explicit revoke, replacement enrollment, access loss, consent loss, or account deletion. Expired-session cleanup must not revoke a renewable row merely because its action bearer expired. Explicit revocation accepts either exact current bearer and compare-and-sets the stable row plus the authenticated generation, so an expired action can clean up while a stale, replaced, or rollback-written generation cannot revoke its replacement. Device-agent routes must also require their distinct `hbds_agent_` prefix before hashing so either `hbds_imessage_` scope can never export wearable credentials across current operation or reader rollback. Re-check active hosted access and historical launch consent on every renewal and member action (the extension has no consent UI, so stale document versions must not break it while members with no launch grant stay fail-closed), while keeping exact self-revocation available after access or consent is lost so cleanup cannot be blocked. A member action also conditionally updates the exact active action row inside its mailbox append transaction, so a revocation or rotation that lands while the body is read cannot enter the mailbox. The member-action body must be a strict, bounded, versioned closed union; never admit client-selected member ids, canonical record ids from the card, arbitrary paths, generic patches, database operations, tool calls, or model fallback. Keep the message URL capability-less: the private-state exceptions are bounded presentation fragments containing immutable values already visible in that private-direct message. A fragment may contain health-related presentation values, but never a member identity, canonical record reference, credential, token, or other authority; it is decoded locally and never requested from the Web origin. Never log the full compact-table URL. Never give the extension a primary login credential. The containing app must explicitly address the shared Keychain group for the derived credential pair while keeping each target's primary session in its private group.
- The same narrow authority-free presentation exception includes V4/V6 workout
  envelopes and V5 challenge-standings envelopes. V3, V4, and V5 carry no
  tracking, identity, canonical references, credentials, tokens, or write
  authority. V6 adds one opaque 64-character lowercase workout binding. Its
  domain-separated first half covers the high-entropy canonical workout id and
  ordered hidden exercise/set-slot identity for member-scoped reads; its second
  half covers the same identity plus the last applied member-action generation.
  A write must match the complete current token under the workout lock, so the stable
  lookup prefix grants no write authority. Ordered identity
  includes source/group identity and set type but excludes mutable set results
  and annotations, so a structural writer invalidates shifted coordinates
  without claiming ownership of unrelated fields when each exercise coordinate
  is distinguishable. If two exercise blocks have the same projected identity
  after exercise order is excluded, the projection cannot prove which block a
  later reorder moved: authoring keeps that workout on truthful read-only V4,
  and the canonical owner rejects any previously issued V6 action while the
  current workout remains ambiguous. It also
  carries a separate opaque 64-character removal binding derived from the hidden
  canonical workout id and complete ordered canonical exercise/set state. That
  binding reveals no raw hidden field and is checked only as a destructive
  stale-state precondition under the existing canonical workout lock; it never
  grants identity or write authority. Neither binding reveals a canonical id or
  member. Authenticated read-only refresh reuses the V6 workout binding: the
  Messages bearer scopes lookup to the current member, runtime requires exactly
  one matching workout in that member's canonical workout records, and the
  embedded presentation must structurally match before current values replace
  it. The current derivation intentionally permits same-workout correlation
  across cards held by one credential owner. Already-sent legacy bindings are
  accepted for reads only when they match current state or the workout's
  empty-prior-action derivation; legacy writes still require an exact current
  match. A forwarded card therefore cannot read the sender's vault. A
  destructive batch is invalid when its typed final visible set
  sequence equals its submitted prestate, because the projection cannot prove
  whether that batch changes the visible structure; reject it before mailbox
  append rather than accepting a meaningless destructive command. Canonical
  persistence atomically records the bounded action id with the workout change,
  and only that exact marker—not visible-state coincidence—proves replay before
  revision, unfinished-record, and destructive preconditions. Every different
  action
  must match the current revision before positional mutation, so a card that
  predates either another direct action or a generic structural reorder fails
  closed even when repeated visible values would make the wrong target appear
  unchanged; indistinguishable duplicate coordinates fail closed before this
  comparison rather than being treated as equal authority. The same bounded
  canonical workout read resolves that marker after the target completes and
  before first-application binding resolution, so replay cannot retarget another
  unfinished workout. This
  adds no client-visible set id or second receipt store. Canonical persistence
  keeps the generic no-deletion guard and exposes set removal only to the
  live-workout member-action owner after the exact binding and snapshot checks
  succeed. An editable note is admitted only when its exact canonical value
  fits the visible 40-character result field; a longer hidden note forces the
  authority-free V4 presentation instead of entering either persisted card
  state or the Linq request.
  The same fail-closed eligibility applies to any duration, distance, RPE,
  bodyweight, assistance, added-load, or mixed result that the typed V6 families
  cannot fully represent; runtime preserves the original V4 actual rather than
  persisting a reduced editable projection.
  Neither binding is ever accepted as authentication and can authorize nothing
  without the separately enrolled scoped bearer; the workout owner uses it
  only as an exact stale-card precondition under the canonical mutation lock.
  V1-V5 presentation envelopes may also reach the bounded
  queryless
  `/imessage/card/v1/:payload.png` route for Linq's static fallback and the
  Telegram daily-nutrition Rich Message visual. That path is
  immutable message content, not an authenticated card API: strict parsing runs
  before bundled asset reads, the renderer performs no database or remote read,
  writes no application log or analytics event, and returns private
  no-store/no-index headers. Never log either complete URL or encoded payload.
- The authenticated companion WHOOP overnight-PRV route accepts only the strict,
  size-bounded six-field `murph.companion.overnight-prv-rmssd.v1` envelope:
  `schema`, `methodVersion`, `nightDate`, `rmssdMs`, `completedWindowCount`,
  and `acceptedWindowCount`. Unknown fields fail, and the only method is
  `prv-rmssd-5m-mean-scheduled-0000-0800-local-v1`.
  The route must never accept, log, persist, or echo exact capture timestamps,
  duration, timezone offset, coverage milliseconds, R-R intervals, raw BLE
  bytes, packet timestamps, heart-rate samples, per-window values, device
  identity, Apple Health values, or WHOOP account data. The phone alone enforces
  its per-window interval coverage policy; the server validates only the
  compact nightly contract, including 84...108 completed windows, at least 48
  accepted windows, and at least 50% acceptance among completed windows.

  After explicit enrollment, iOS continuously subscribes to the band and owns
  the fixed `00:00–08:00` local schedule. It freezes the schedule's timezone
  rules for each night. A fully traversed occurrence is bounded to 84...108
  completed five-minute windows: typically 84, 96, or 108, with intermediate
  counts such as 90 or 102 when the zone shifts by half an hour. The backend
  owns no capture scheduler. The only health-derived local persistence allowed is one
  schema-versioned, OS-protected scalar checkpoint for the current scheduled
  night plus at most three already-derived strict-envelope outbox entries. The
  checkpoint is limited to frozen schedule/night identity, window position,
  completed/accepted counts, and accepted-RMSSD sum. The exact app-scoped
  CoreBluetooth peripheral UUID may persist in the same protected local state
  solely to restore the enrolled band, but it never uploads or enters logs. Raw
  intervals, packets, heart-rate samples, partial-window state, per-window
  values, WHOOP account identity, and every other band identifier remain
  memory-only; the current partial window is discarded across a process gap.
  Exact capture times, duration, timezone details, and coverage are neither
  uploaded nor logged.

  The local Connect WHOOP control enrolls only the CoreBluetooth band and must
  not send hosted `connectionIntent: "connect"`. Known same-member passive SDK
  repair sends `resume`. A fresh or unproven install omits intent so durable
  server state decides: exactly one established row resumes, zero provider rows
  may establish the first lane, and terminal or ambiguous state rejects without
  mutation. Only a future visible hosted-health/Junction Reconnect action may
  send `connect` and create or reactivate the hosted lane. Data ingress and
  outbox retry may not. Local band disconnect or sign-out disables BLE resume
  and clears the local enrollment, checkpoint, peripheral UUID, and unsent
  outbox after cleanup without silently changing hosted connection state.
  Force-quit prevents iOS from relaunching the app for BLE until the member
  opens Murph again; a single local watchdog notification may be continually
  postponed while callbacks are healthy and fire only when reopening is needed.
  That notification must contain no health value, band identifier, or account
  identifier.

  The route reuses one authenticated, consent-gated, active member-owned
  Junction connection and never establishes, recreates, or reactivates one from
  data ingress. The first accepted strict envelope owns `(connection,
  nightDate)` for 30 days. Inspect that replay identity before first-admission
  freshness and connection gates: exact retries are no-ops, changed content
  conflicts, and expired or unseen work must pass current admission. The
  web-owned receipt stores only member/connection binding, a hashed receipt id,
  strict-envelope hash, and creation time, never the observation or a capture
  identifier. It is excluded from hosted workspace snapshots, lazily expires
  through its indexed owner/connection/time path, and is capped at 64 rows per
  connection.

  Accepted envelopes enter the existing encrypted device-sync dirty-payload
  handoff and canonical importer path. Web, runtime, and importer boundaries
  recompute the SHA-256 admission identity; the same local job row survives
  yield, lease expiry, retryable failure, hosted refetch, cold restore, and
  disconnect. Acknowledge the hosted payload only after canonical success or
  the exact structurally invalid terminal result. Runtime hydration keeps its
  existing hosted-connection-first identity binding and fail-closed legacy
  consolidation rules.

  Receipt cardinality is connection plus `nightDate`; canonical cardinality is
  vault plus source (`whoop`) plus `nightDate`. Import stores one immutable
  summary-grain `whoop-ble-overnight-prv-rmssd` observation with a synthetic
  12:00Z `occurredAt` and no event `timeZone`. The metric has no generic `hrv`
  or biomarker alias. This is a beta wellness pulse-rate-variability
  estimate, not clinical ECG HRV, WHOOP's proprietary overnight HRV, or WHOOP
  Recovery. Apple HealthKit SDNN remains
  `hrv-sdnn`, and the existing provider resolver keeps WHOOP Recovery/Oura HRV
  under its single selected daily `hrv-rmssd` owner. Deploy the
  runtime consumer first with immediate container rollout, runner-bundle
  fingerprint proof, and a compact import smoke; deploy web second and release
  iOS last. Web must understand `resume`, omitted-intent server inference, and
  the future explicit `connect` authority before the automatic client ships.
  Direct-BLE enrollment sends no hosted lifecycle intent. Separately, known
  same-member passive SDK repair uses `resume`, while a fresh/unproven install
  omits intent and may establish only when zero provider rows exist. Terminal
  or ambiguous state rejects, and omission must never reverse a durable
  disconnect. Before iOS distribution,
  require a signed physical-iPhone
  continuous-stream and overnight WHOOP 5/MG capture-to-query test, including
  background, reconnect, force-quit-watchdog, DST, and timezone-change cases;
  network/log proof that forbidden raw data is absent; and paired-ECG
  validation. Once scheduled-method clients ship, keep web and runtime support
  until those clients and all staged envelopes have drained. Roll back in
  reverse order, draining staged work before runtime support is removed.
- Junction webhook delivery uses Junction signature verification. Retired direct WHOOP, Oura, and Strava transports are not registered.
- Personal Starter image generation and editing require subscription access
  from the canonical usage gate. A saved payment card alone grants no access.
  The signed, runtime-member-bound Web callback is enforced before Cloudflare
  Images API egress and native image tools in Responses HTTP requests.
  Opaque Responses WebSockets require image access at handshake; denied or
  unavailable access returns HTTP 426 for native Codex HTTPS fallback. HTTP
  images recheck access per request; an admitted socket retains its image
  eligibility until it closes. Existing container destruction owns consent
  revocation, and every new handshake revalidates runtime authority. Normal
  Pulse or eligible Group signup
  owns personal recovery; existing paid and Family allowances remain authoritative.
  Group image access additionally requires that the container owner has their
  own paid plan or active Family sponsorship, an active sponsorship
  authorization, or remaining credit on a fulfilled, paid purchase for that
  exact container.
  House allowance and ops-granted credit alone never establish paid image access.
  See the [Starter usage owner](product-specs/starter-usage.md#text-entry-and-image-access)
  for billing authority, abuse email signals, and deployment ordering.
- Hosted Linq first-contact admission is a web-owned OpenAI egress path for unknown first-contact candidates. Keep `HOSTED_ONBOARDING_LINQ_FIRST_CONTACT_ADMISSION_OPENAI_API_KEY` or the fallback `OPENAI_API_KEY` in web environment configuration only. The approved classifier input is bounded first-contact text plus sparse contact-kind/part-type metadata and a fixed `imessage`/`sms`/`rcs`/`unknown` service enum; do not add member ids, raw provider payloads, routing secrets, invite codes, mailbox bodies, transcripts, contact lookup keys, attachments, or prior conversation context. Do not persist classifier prompts, raw responses, model rationales, provider response bodies, or raw first-contact message text. The legacy nullable rejected-message-text column is retained only as an ignored deploy-skew compatibility column during the expand/contract rollout, and the migration scrubs existing values rather than dropping the column under old app code. Persist only the event-id keyed terminal allow/block decision with confidence/source so replay and concurrency observe the same admission result, and keep that decision write duplicate-safe by event id without relying on caught unique-constraint errors inside open transactions. An instant-start invite may retain that event id as single-owner provenance for the exact original inbound. Only the transaction whose unique phone-identity insert creates a genuinely new member may mint that authority; a loser retries before invite or accounting work, and an existing member without the exact token remains on the signup path. Activation requires the referenced decision to remain a model-source allow and revalidates the exact invite and event under the member and usage-credit beneficiary lock before appending the semantic-keyed starter grant. A different inbound cannot reuse that authority. Logs may include only sanitized confidence/source/failure metadata, safe bounded provider error code/type/message/request-id-presence, and event id suffixes. When admission enforcement is enabled, textless deterministic blocks, explicit classifier blocks, OpenAI refusal, content-filter outcomes, and first-contact budget exhaustion must be acknowledged as blocked without member creation, invite creation, reply send, read receipt, wake, or mailbox side effects. When enforcement is off, a genuinely unknown member on a provider-authenticated direct iMessage, SMS, or RCS from a configured E.164 phone prefix may use the classifier solely to qualify for instant start: only a persisted `allow` with `source=model` and exact same-line routing may enter the starter-usage path. That path creates no Stripe Customer or Subscription and cannot charge a saved payment method. Model blocks, deterministic fail-open decisions, classifier unavailability, budget exhaustion, groups, non-iMessage email handles, unsupported prefixes, unrelated existing members, conflicting billing history, and cross-line routing must retain the existing signup-link or ignored behavior and must never mint instant-start entitlement. Calling-code or phone-prefix filtering is abuse friction, not nationality, residence, carrier, or fraud attestation. The default is an explicitly reviewed launch-market list, and operators may replace it through `HOSTED_ONBOARDING_LINQ_INSTANT_START_PHONE_PREFIXES`; `+1` still includes the full NANP.
- The Linq "on it" tapback is a second web-owned OpenAI egress path. After an
  active member's direct iMessage wake has been handed off, or an accepted group
  iMessage names Murph as a case-insensitive whole word, Web may send that one
  inbound's text (bounded to 1,000 characters) and up to two of its provider-signed
  `https` image URLs to the OpenAI Decisions API, with no member ids, routing
  data, prior conversation, or vault content. Unnamed groups schedule no work.
  Named groups first read the existing runtime access/usage owner in a bounded
  after-response transaction; denial or error prevents classification and send.
  This advisory check does not reserve usage or guarantee a reply. Durable input
  admission and runtime usage authority remain unchanged.
  Classification and send run only after response and never delay webhook, wake,
  or reply. The existing four-second task budget includes the group read;
  classification has a three-second timeout. Any failure stays quiet.
  Persist only per-chat burst timestamps, the blinded target-message key, and
  reaction in `hosted_linq_ack_reaction`; never persist message content or raw
  classifier output. Diagnostics carry only outcome, kind, heavy flag, error
  name, and timings. Direct and group chats share ordinary burst suppression
  and the five-minute live-conversation rule for quick requests. Typing coverage,
  progress suppression, and runtime reaction lookup remain direct-only.
  It stays off unless `HOSTED_LINQ_ACK_REACTIONS=on`; the key is
  `HOSTED_LINQ_ACK_REACTION_OPENAI_API_KEY` with the `OPENAI_API_KEY` fallback,
  in Web configuration only.
- For an eligible direct iMessage containing exactly one non-empty text part,
  Web first claims the exact chat/event in the existing Linq delivery ledger
  under the chat ownership lock. It may then run one separate tool-free
  first-reply request beside the admission classifier, enrollment, and runtime
  prewarm. Its provider-visible input is only the same bounded first-contact
  text plus fixed Murph instructions and a strict welcome-or-answer schema. It receives
  no member or account context, prior conversation, attachments, tools, Web
  access, routing values, or action authority, and uses `store=false`. The
  package-owned canonical welcome is substituted exactly for greetings and
  identity/capability openers; model-authored answers must explain capability
  limits honestly rather than claim personal context or completed actions. Web rejects
  empty, oversized, or URL-bearing reply text before egress. Do not log or
  persist the raw provider response. Before Linq dispatch, seal the exact
  selected reply with the member secure-box owner and persist only that
  ciphertext, its schema, and its member relation on the existing delivery
  ledger. Clear all three fields atomically after accepted delivery or before
  ordinary-runtime fallback following a definitive provider rejection. The
  member relation cascades any still-pending private payload during account
  deletion. Classifier failure, non-model allow sources, attachments,
  multipart messages, unsupported routes, or model unavailability must never
  enter provider dispatch on this reply path. Because the pre-generation claim
  is speculative only to preserve classifier/generation overlap, Web retains it
  after planning only for an exact model-approved active direct wake. Every
  other successfully planned outcome settles only an untouched empty reservation
  before signup or alternate-route egress. A caught planning failure abandons
  only this request's winning generation reservation. Settlement names its exact
  attemptedAt version under the chat lock. First-turn claims become stale after
  five minutes: one bounded provider POST does not need the fifteen-minute
  usage-notice interval. Exact replay may reclaim with the same provider key;
  abandonment without the owning version, a later event, or runtime egress may
  skip only a stale empty reservation by row id and exact attemptedAt. A missed skip stays blocked, and
  a failed enclosing plan rolls the skip back. The old owner's dispatch cannot
  seal or send after a skip; exact replay takes the ordinary path. The chat check
  uses one ledger read and at most one set-based write, matching each stale row's
  exact attempt; a clean chat performs no write. Later-event and egress checks
  never close sealed or held obligations, and an absent row stays absent. The
  request retains every source part type in order, so
  multiple text parts remain multipart even when their bounded classifier text
  is joined. The classifier keeps its 2,000-character bound, but instant reply
  eligibility also requires the normalized source text to be complete at that
  bound; a longer supported text remains on the ordinary runtime path with its
  full mailbox value. At runtime Linq provider entry, Web propagates the already
  validated source event and, under the existing chat lock, reopens that exact
  instant delivery row. An unresolved row defers runtime dispatch, a
  provider-correlated row terminates the stale runtime reply as already
  answered, and only absence, an untouched empty skip, or a certified empty
  first-dispatch rejection permits the runtime provider claim. Provider
  acceptance is irreversible sender ownership even when it observes a buffered
  failed receipt; later receipts remain evidence and never authorize a second
  response. The already-answered result preserves
  its exact reason while terminally superseding the stale runtime outbox intent,
  without a retry, failure-recovery input, or recovery wake. An exact replay
  cannot reopen an untouched empty skip or a certified first-dispatch rejection.
  Only the winning first dispatch can atomically certify rejection and clear its
  payload with its exact attemptedAt version. Rejected retries retain the sealed
  body, but Web does not resend them. A held row keeps vetoing every real send
  for its exact input and any turn with no later member message. When a later
  member message exists, a turn-commit probe may pass even if that message does
  not join the held input's turn. A real send still aimed at the held input ends
  as superseded, with no retry, failure-recovery input or recovery wake. Intent
  or idempotency check-only requests use the same terminal contract; reaction
  and progress purposes retain the retryable veto. A reply to the later message
  can repeat part of an earlier reply that landed, but never sends again for
  the held input.
  Legacy skipped payloads, uncertified empty
  failures, and incomplete tuples hold only their exact input. This template-specific
  rule does not change signup or notice retries.
- Inbound message content written by the retention-capable owners has one receipt-anchored 30-day maximum across hosted mailbox ciphertext, vault capture text/raw fields, out-of-line text, parser bundles, SQLite/FTS projections, assistant input events, and user transcript entries. The deadline is inclusive and active or retryable work cannot extend it. Every new user transcript entry carries `contentReceivedAt`; retention must never infer a missing legacy receipt from transcript `createdAt`, an accepted-turn journal, or an input event because normal settled-snapshot cleanup may already have discarded that join. The phase-one rollout therefore preserves unstamped legacy transcript entries while re-arming existing snapshots once to queue cleanup of every carrier with trustworthy receipt evidence; the rollout remains incomplete until that queue drains. Only after both 30 complete days from verified stamping-capable runner convergence and phase-one drain completion may a separate phase-two migration re-arm those snapshots again and retire every remaining unstamped user entry. Postgres cleanup deletes sidecar payload ciphertext, clears inline payload fields, and retains only structural mailbox metadata. If a conversation message reaches the deadline without terminal handling, the existing mailbox row becomes a durable `policy_non_reply.content_expired` tombstone and the runtime records its existing suppression evidence before local content retirement; neither owner may silently delete accepted work or later resurrect it as replyable. Promoted canonical health facts, explicit user saves/pins, Murph replies, delivery evidence, and content-free structural/audit metadata are outside this inbound-message-content policy and retain their owning lifecycle.
- The Cloudflare `runtime/ensure-processing` route accepts exactly two credentials: the Temporal orchestrator's web-callback signature and web's Vercel OIDC identity (the same identity already used by the browser-vault/status/deletion control routes). Authorization dispatches on the credential the caller presented and never falls through a failed signature to OIDC or vice versa. The web direct wake is an ephemeral latency hint for eligible Linq and Assistant Ask request/completion mailbox appends. Linq may overlap Temporal acknowledgement only after the signal owner validates current member/participant access, exact mailbox ownership, and the live request deadline, then starts the pointer-only Temporal request. Webhook success still requires Temporal acknowledgement; failure remains retryable even if the hint has started. Assistant Ask keeps its post-acknowledgement hint. The hint carries no message payload, mints diagnostics-only `web-ingress-` attempt ids, and grants Web no authority beyond the validated signal; the `triggeredByWebDirect` diagnostic is derived from the authorizing credential, never from caller-supplied fields. Hosted R2 reads, writes, restores, presigns, and account deletion use one environment-selected ENAM bucket; authenticated callers cannot select a bucket, region, or presign target. The Assistant Ask child receives only the server-bound requester membership `participantId` as immutable identity context: first-person references require an exact `read_shared` participant match, while display names, handles, member order, and the opaque id itself are forbidden output authority.
- Web is the sole relationship and result-destination authority for one-time current-sender
  Assistant Ask. The `ask_current_sender` action accepts only an opaque
  `message_ref` from the current accepted group turn, so each independent
  requester can be submitted without granting target authority. Web reopens
  that exact source, preserves Linq and Telegram native-reply
  evidence, revalidates the group route, and resolves its author. The selected
  ref and a model-provided origin from an old runner are untrusted inputs to the
  same exact-source check; no model output may select a sender, member,
  question, destination address, or route.
- The conversational model infers group, private, or genuine audience
  ambiguity for one exact accepted ref. Admission fixes the corresponding
  result destination before
  personal-model work. Group admission first requires a trusted notice bound to
  the same source ref. Private admission requires a current same-channel
  `direct-member` route. The requested wake persists one
  `current_sender_personal` read target, a separate `origin_context` or
  same-channel `requester_direct` result destination, and its matching
  permission digest. The request identity remains the exact source, so replay
  cannot change the destination. The personal candidate plus fresh outgoing
  reviewer may only allow or deny disclosure under that fixed permission. An
  ambiguity stores only a short-lived group/sender pointer to the original
  input/session and causal sequence; replacement is causally monotonic, another
  sender cannot claim it, and failed admission rolls back its claim.
  Current-sender clarification and continuation transitions run on the existing
  stateful dynamic-tool chain in provider request order, so a later continuation
  cannot overtake an earlier clarification or its required notice boundary;
  independent new exact-ref requests remain concurrent.
- At the accepted App Server request boundary, strict parsing precedes one
  turn-local decision claim per exact accepted ref in App Server request
  arrival order. The claim occurs before dynamic-tool lane selection, the
  pre-tool hook, notice, or Web work and distinguishes clarification, group,
  private, new, and continuation semantics. A different same-ref decision
  fails there. Exact repeated group decisions share one in-flight notice, and
  notice failure retains the group claim for that invocation instead of
  allowing a private switch. Different exact refs remain independently
  concurrent. This claim is invocation-local only; Web's canonical exact-source
  request identity remains the durable replay and disclosure-destination fence.
- A successful current-sender completion cannot change result destination.
  `assistant.ask.completed` is the group path and remains bound to the exact
  origin request and synthetic group runtime. Linq and Telegram carry its exact
  completion proof into the existing Web-owned provider-entry authority
  transaction; stale disclosure authority replaces the answer with fixed
  non-disclosing text before provider dispatch. A structurally valid answered
  `origin_context` completion that loses current-sender personal runtime access
  after persistence uses that same fixed fallback at provider entry instead of
  stranding the group terminal. Invalid envelopes and destination mismatches
  remain authority failures.
  `assistant.notification.requested` is the private path and may target only
  the source sender's current same-channel `direct-member` route, with
  `threadIsDirect: true`, queue-only dispatch, exact reviewed text, and no
  external group-thread authority. It uses a separate deterministic delivery
  identity so it cannot occupy the canonical group completion/fallback
  identity. If the route is lost before completion or at provider entry, or if
  the request expires before prepare, Web discards the private answer and
  persists a fresh `cannot_answer` completion to the already-authorized origin
  group. It never redirects or exposes the private answer. Provider entry still
  revalidates expiry, exact text digest, the same personal member, and the
  current same-channel direct route before any private provider call. A
  committed group fallback permanently supersedes the pending private effect:
  authority replay returns that exact fallback before route recovery can
  authorize a send. Conversely, expired detached-control replay re-hands a
  still-valid private effect instead of appending another group terminal; only
  its provider-entry authority may convert that effect to the fixed fallback.
  A current-sender `assistant.ask.requested` keeps its encrypted wake after the
  ten-minute request expiry only while its system sequence remains ahead of the
  durable consumed watermark, so Web can still persist that terminal result.
  The mailbox's 30-day privacy deadline remains absolute. If that deadline
  retires the wake first, Web returns the explicit `content_expired` terminal
  reason and the runtime may retire only that unrecoverable request; ordinary
  `expired` or `unavailable` responses still cannot substitute for the required
  current-sender completion. Other Assistant Ask targets retain their ordinary
  expiry behavior.
- Rolling compatibility is legacy-facing only. New callers use one strict body
  marker. New Web rejects deployed unmarked old `ask_current_sender` requests:
  the old runtime cannot prove the required exact-room notice happened before
  the personal read. During Web-first rollout, that optional group consultation
  fails closed until the runtime is recycled. Deployed unmarked
  `message_current_sender` remains accepted because private delivery has no room
  notice prerequisite. The undeployed dual URL marker, model-authored
  destination fields, and intermediate request-id alias are not compatibility
  surfaces.
  Already-accepted former request ids and `group_sender` /
  `group_sender_private` targets drain only under their stored target kind and
  permission digest; new requests write only `current_sender_personal` plus the
  separate destination. After all old runners are recycled, retain this seam for
  the ten-minute request TTL plus the one-minute detached-queue retry margin,
  then remove the old action parser, former request-id readers, and
  neutral-permission drain branch together.

- A member-reported group daily metric uses the same exact accepted-input sender
  authority and accepts no model-supplied member id. Web reopens the encrypted
  group wake under the authenticated synthetic runtime, revalidates the current
  non-direct route and canonical sender, and targets only that sender's active
  personal runtime. The encrypted payload contains only the exact civil date,
  canonical metric slug, finite numeric value, and compact unit admitted by the
  closed contract. Its deterministic identity binds group runtime, accepted
  input, date, and metric; an exact replay is idempotent and changed value or
  unit conflicts. The personal runtime stores it as `manual` evidence beside
  device observations. Neither the group runtime nor Web may overwrite device
  evidence, persist a second plaintext health-value copy, or derive correction
  authority from a display name, roster order, visible projection, or provider
  handle.
- The hosted assistant-configuration tool may reach only the bounded signed `POST /api/internal/hosted-execution/assistant-configuration/tool` web callback through `web-control.worker` under the exact active runtime write fence. The callback binds the operation to the runtime-authenticated member, accepts only the closed hosted product model set and common `low`/`medium`/`high`/`xhigh` reasoning set, and re-derives active personal access plus Sol's paid-Edge entitlement from web-owned Postgres state. Reads need no member decision. Assistant-driven updates require an explicit request in eligible accepted user input for that turn. The runtime forwards only the terminal input id from a locally revalidated, bounded exact-successor provider batch; inside the mutation transaction, web binds it to the callback member and exactly one live conversation-lane mailbox row before the matching field-level preference write. Missing, legacy, mismatched, or ambiguous input authority fails closed. Never trust a model-provided member id, plan, availability list, current preference, causal sequence, or configuration claim as authority. A successful mutation changes only nullable web-owned next-turn preference fields; it must not mutate the running turn, mint a wake, or return billing records, credentials, or other member data to the runtime. The control request accepts only the input-bound update shape and rejects approval or resolved-target fields before the handler runs. The authenticated Settings form remains a separate direct member-action boundary protected by the normal app session and CSRF controls.
- Only an authoritative assistant-configuration web response with `updated` or `unchanged` status may refresh the ephemeral target for later provider turns in that invocation. Failure statuses leave it unchanged, the current turn remains immutable, and web remains the sole durable preference owner. A model or reasoning change must preserve the provider-native Codex thread and apply both settings on the next separately accepted `turn/start`; it must not bootstrap a replacement thread merely because those preferences changed. Idle compaction must attribute usage from the model actually bound to the warm thread rather than the future preference and skip provider work when that bound model cannot be priced.
- The hosted plan-usage tool may reach only the bounded signed `POST /api/internal/hosted-execution/plan-usage/tool` web callback through `web-control.worker` under the exact active runtime write fence. It accepts no model-provided member id or arguments: web binds the read to the runtime-authenticated member and returns the same bounded usage projection used by Settings. Web alone derives access, plan labels, percentages, forecast, and any recommended billing action from current Postgres state. The tool has no Stripe read or mutation authority, cannot create or lock an allowance period, and must return `group_not_supported` for synthetic thread containers rather than exposing personal billing facts in a group runtime.
- The Cloudflare Telegram usage-limit notice route accepts only web's exact project- and environment-pinned Vercel OIDC identity and requires the bound-user header to match the route user. Web owns the durable delivery claim plus recipient and message selection; the Worker accepts only the narrow send tuple and owns Telegram credential injection. Vercel OIDC is the sole intended web-to-Worker credential for this route; do not add a co-located shared signing secret that cannot prove the database claim or prevent replay. The runner cannot call this route. After OIDC and request validation, web atomically starts the exact period-scoped delivery immediately before the request, retries only failures proven pre-provider or explicit Telegram rate limits, and treats other post-dispatch uncertainty as terminal because Telegram has no idempotent-send primitive. The delivery row is the sole durable dispatch owner; do not add a parallel allowance-period marker.
- The Cloudflare-to-web hosted runtime owner-release callback is a separate narrow signed control-plane acknowledgement, not a work payload or scheduler. Cloudflare may call it once only after an exact successful completion clears the matching write fence, with no request body and a timeout capped at two seconds; a just-finished future mailbox retry continuation skips the callback. The signed query carries only the bounded opaque `runtimeAttemptId` whose fence was cleared and the optional exact positive `immediateRecheckRequested=1` edge. Web derives the user only from the signed user header and applies the normal nonce/replay checks. For actionable work it emits pointer-only `runtime_owner_released`; Temporal may release an accepted-processing horizon only when that attempt id matches, so a delayed callback cannot release a newer owner. Legacy callbacks without the attempt pointer remain facts-only `runtime_recheck_requested` signals during rollout. Web never infers work from a persisted due wake alone. The positive edge is normally transient invocation output for a newly committed default or retention schedule that this invocation produced but did not service; inherited or already-attempted wakes do not emit it on the ordinary result path. The narrow exception is transport-loss recovery after explicit inactive-container proof and durable workspace-version advance: because attempt-local provenance is unavailable, Cloudflare may conservatively emit the edge for a recovered due default wake, causing one facts re-read. Known future mailbox retry continuations never emit it. Empty facts and suppressed retry continuations leave the existing owner horizon intact. Do not persist the edge or add mailbox content, checkpoint refs, wake metadata, secrets, or provider data to this callback. Failure is non-fatal and Cloudflare must not retry it or reinterpret the completed runtime result. The exact completion winner may separately notify the token's runner-container name with attempt, generation, and user identity only. That internal metadata-only RPC is lifecycle advice, not completion authority: the container must match an in-memory successful result before cleanup, and that result alone owns the interaction-generation baseline captured at invocation admission. Every mismatch or delivery failure falls back to the existing timer without exposing result or provider data.
- The internal container-process-to-UserRunner completion receipt is not a second completion authority. The container entrypoint may send it only for a parsed successful result and only after clearing the invocation's wake and abort pointers, decrementing active work, and cleaning request transport. The internal runner-control route requires the exact attempt and generation headers, binds the request to the routed user, bounds and parses the result body, and then calls UserRunner's existing atomic completion method without a separate validation read. UserRunner must compare the runtime-kind user, attempt, and generation before using the existing full-token completion compare-and-swap; stale, duplicate, mismatched, or storage-failed receipts are not recorded. The ordinary outer result remains the normal completion path. Receipt failure must preserve that completed result, and checkpoint success, container stop, idle expiry, or elapsed time remain insufficient authority.
- The completion receipt wait is capped at one second by both a fetch abort and an independent hard deadline. An unavailable route, non-success response, transport failure, invalid response, or non-settling fetch records only a safe `not_recorded` diagnostic and cannot change the completed result, add a retry, or delay shutdown drain beyond that bound. Successful diagnostics distinguish only `recorded` from `not_recorded`; UserRunner owns the more precise durable failure reason.
- Cloudflare Durable Object storage that holds hosted gateway projections, gateway event logs, or similar hot derived user data must stay encrypted at rest with the worker's hosted storage crypto rather than being persisted as plaintext coordination state.
- Hosted R2 storage namespace ids are metadata-opacity helpers, not auth boundaries. The deterministic `hsn_${hash(userId)}` namespace is acceptable only while hosted user ids remain high-entropy random ids, R2 buckets stay private, and stored payloads stay encrypted. Do not log, export, or expose hosted R2 object keys or namespace ids to users or third parties; enforce access through signed control-plane requests, Durable Object user binding, crypto context authority, and explicit ownership checks. If user ids become guessable or any R2 object key/listing can leak outside trusted runtime operators, switch the namespace to a stored random per-user `storageNamespaceId` or a versioned secret-HMAC-derived value before exposing that surface.
- Hosted per-user env overrides are for per-user credentials and verified-identity metadata only. They must never be allowed to set executable selectors or process-control variables such as `FFMPEG_COMMAND`, `WHISPER_COMMAND`, `WHISPER_MODEL_PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, or `DYLD_INSERT_LIBRARIES`, because those values can steer subprocess execution inside the hosted runner.
- Every member-scoped hosted runner operation that can decrypt private content, access hosted artifacts, call the signed web control plane, or mutate durable state must validate the exact active UserRunner write fence at its owning Cloudflare route before the read or effect. The fence binds the claimed member, attempt, and lease generation; a bound-user header or Cloudflare container id is not authority. Runtime transports and operation-specific clients attach the current lease without introducing a second identity source. The pre-binding container-fatal sink remains the sole log-only exception.
- Postgres runtime access, suspension, and health-data consent policy is checked at
  claim admission. A later policy change blocks new admission; admitted work may
  finish until existing completion or retirement ends its ownership. Provider
  validation and canonical callback ownership do not repeat account admission
  policy. Exact caller credentials, generation/write ownership, provider operation
  policy, and managed spending enforcement remain mandatory. See
  `agent-docs/references/hosted-postgres-runtime.md` for the runtime contract.
- Cloudflare hosted provider credentials for intercepted OpenAI, ElevenLabs, xAI, Mapbox, Linq, Telegram, hosted data API, and Workers AI transcription egress must remain Worker-owned. Provider egress resolves Cloudflare's platform-supplied container ID and class to the exact controller; immutable member binding, a registered invocation receipt, and native settlement state grant access. SDK credential slots contain only a known placeholder. Legacy bearer tokens and headers do not grant provider access. The Worker applies provider operation policy and injects real secrets only upstream. Completion and native retirement deny new provider calls. Postgres owns admission, canonical writes, and accounting; its existing retirement path must reach the native controller to revoke provider access. This authenticates the admitted container, not separate processes inside it: recipient binding and idempotency remain with the ordinary outbound-intent journal. Codex-native managed OpenAI search remains restricted to exact `POST /v1/alpha/search` with upstream-header stripping. The reviewed Codex route inventory is a test-only upgrade gate, not a production policy owner: required CI resolves the version-derived upstream tag and verifies its exact commit, which pins the `codex-rs/codex-api/src` tree, before accepting the source-reviewed manifest, native binary scans provide cross-platform corroboration and fail on unclassified candidates, and neither surface may auto-admit provider egress. ElevenLabs egress is restricted to bounded MP3 text-to-speech requests; xAI egress is restricted to bounded `POST /v1/responses` requests carrying exactly one `x_search` server-side tool entry with handle/date filters, documented boolean image/video-understanding flags, and storage disabled; successful responses start best-effort post-hoc recording of the provider-reported exact cost (`usage.cost_in_usd_ticks`) off the foreground reply path, failed provider calls are never billed, a Murph-side accounting outage can leave a completed call unbilled, and the trusted per-turn call ceiling bounds spend; Exa egress is restricted to `POST /search` with the exact bounded `research scout` request shape, `research paper` category, a caller-supplied publication window (the Worker enforces well-formedness only: `since < until` and `until` not in the future beyond a small clock skew), and a focused or legacy-batch query whose profile values all belong to the finite server-owned concept set before canonical reconstruction and credential injection; Linq egress is restricted to the runtime read/send/voice/reaction/typing/read-receipt/message-cleanup route matrix documented in `apps/cloudflare/README.md`; Mapbox remains restricted to read-only GET allowlisted path families. While hosted-agent arbitrary internet egress remains enabled, unclassified outbound requests are an explicit open-internet passthrough mode: they must strip runtime authority headers and must not receive Worker-owned provider credentials.
- The hosted `murph.submit_product_feedback` dynamic tool is a model-controlled intake surface for product feedback and one fixed private-chat moderation review marker. Expose it only for hosted provider requests with accepted user-authored assistant input or the exact private weekly usage optimizer occurrence described below. For a direct request that Murph participate in explicit sexual roleplay, the moderation_review kind accepts only the fixed category summary and empty changelog ids. The current private action scope and a callback-bound person account are required. An operator reviews the marker before deciding on any suspension. Outside that marker and the bounded audit, use it only after explicit product frustration, a feature request, product interest including shipped changelog items, clear inferred workflow friction, or repeated Murph-observed product/tool friction. The payload must stay to allowlisted feedback kind, a concise bounded de-identified product-only summary, plus optional server-validated changelog ids. The summary must abstract private context to the least-specific product concept needed for triage and must not store health data, health values, diagnoses, medications, raw user wording, raw conversation or voice-memo content, names, handles, user or account identifiers, contact details, locations, relationships, secrets, provider payloads, tags, topics, or unrelated context. Shared parsing and web persistence must apply the shared deterministic redaction pass for high-confidence contact, identifier, network, secret-shaped, and common exact-health-value patterns before recording. That pass is best-effort defense-in-depth over recognizable shapes, not a semantic guarantee: a summary written in violation of the model-facing contract can retain a sensitive value the patterns do not recognize, and the repository owner has explicitly accepted that residual risk for anonymous free-text rows instead of requiring a fail-closed semantic boundary that would drop or truncate feedback. The primary privacy boundary for summary content is the model-facing contract above; the scrub is never permission to send raw sensitive text, and new patterns should be added only for recurring high-confidence shapes rather than chasing every natural-language spelling. Cloudflare may reach the web recording route only through the signed web-control callback allowlist. The callback-bound member authenticates and authorizes the write while Web owns linkage: ordinary rows retain the authenticated private member or synthetic group-container member. The reserved weekly usage-audit prefix instead selects anonymous storage with no member linkage and a domain-separated, member-bound HMAC row id using the existing Web app-session key; a publicly enumerable occurrence hash is never the persisted id. Missing key configuration fails before persistence. The payload cannot supply an arbitrary linkage target. Group linkage identifies the container, never an individual speaker; linked rows follow the existing member deletion cascade. `member_id` remains nullable and server-controlled, and new deterministic feedback ids must not encode member identity. Response surfaces should return only opaque feedback ids plus recorded/dedup status.
- Tool authority for the reserved support-escalation shape exists only for an explicit Murph human-support request in a verified private direct conversation. That request authorizes one account-linked call whose summary begins with the exact reserved prefix and continues with Murph's concise, bounded, de-identified product-only explanation in its own words. The model-facing contract forbids copied or quoted conversation text and every private category forbidden for ordinary feedback; shared parsing and Web persistence apply the same deterministic sanitizer before recording. The linked marker remains fixed server-authored metadata while the explanation is stored in a separate anonymous detail row. The explicit human-support request also authorizes the paired Web owner to disclose that sanitized explanation beside the internal member id to the dedicated support recipient. This intentionally accepts the same residual semantic-redaction risk described above for the explanation while never treating raw conversation text as disclosure authority. The anonymous explanation also enters the configured general product-feedback digest without the linked marker or member id and follows ordinary anonymous-feedback retention after account deletion; the linked marker is deleted with the account. Those existing audience and retention owners preserve de-identified product triage without adding another state or lifecycle path. Every value under the exact reserved prefix must enter the support owner; empty, wrong-kind, changelog-linked, group, and unverified shapes fail closed before persistence. A generic bug handoff does not authorize the reserved shape. The support address remains opt-in and appears only when explicitly requested.
- The reserved verified-private support-escalation shape is the narrow internal-email exception to ordinary feedback disclosure. Web persists one fixed server-authored member-linked marker and one anonymous row containing only the prefix-stripped sanitized explanation, then may pair that read-back explanation with the callback-bound member id and internal feedback id in the immediate support alert. Both rows must validate before provider entry. Replay treats the first stored anonymous explanation as authority and reproduces the same body and provider idempotency key even if a later callback rewords the issue; missing, member-linked, empty, unsanitized, overlong, or still-prefixed stored detail fails before Resend. The alert remains plain text, fixed-recipient, daily-capped, and forbidden from including raw or quoted member text or any private category prohibited by the model-facing contract. The explicit request authorizes only Murph's sanitized de-identified product explanation beside identity, with the same documented residual semantic-redaction risk; it never authorizes transcript disclosure.
- The internal product-feedback digest may disclose only the fixed
  server-owned kind and neutral ordinal member/group-section labels, truthful grouped
  per-kind counts, and the
  capture-scrubbed de-identified product-feedback summaries of the four
  allowlisted kinds to the dedicated configured operator recipient list
  through the existing Resend transport. The row read may use Web's existing
  server-controlled member id only as an in-memory grouping key; that id must
  not enter the email body, and the digest must not read the member relation,
  contact data, or infer a human from a synthetic group runtime. Linked private
  and group-container rows use neutral `Member / group` headings. Historical
  unlinked groupchat and truly anonymous rows share one final section. The disclosure boundary for summary
  text is the capture side: the recording path stores only a bounded de-identified product-only
  summary written under the model-facing contract and passed through the
  shared deterministic redaction pass, so the digest renders stored summaries
  verbatim. Its bounded, deterministically ordered row query must select only
  kind, member id, and summary; its count aggregate groups only by kind; and
  neither may read an internal feedback id, changelog metadata, or any other
  private row content. The cron route must retain the shared
  timing-safe Vercel bearer check before any database read, missing
  configuration must fail before that read, and recipient addresses must
  remain environment-held and absent from logs.
- The hosted `murph.personalization` dynamic tool is a callback-bound current-runtime tone/voice control surface. Expose it only when the active hosted execution context carries the dedicated personalization port; planning may register it for a private direct turn or an authenticated hosted Linq group turn, never for group email or an unverified audience. Do not route it through the shell-facing CLI or add a second authority token. Cloudflare must validate the active runtime write fence before forwarding its signed `web-control.worker` callback, forward the validated fence headers, and sign only the fence-bound runtime member; missing, stale, wrong-generation, or cross-member fences fail closed. In a direct runtime that member is the person. In a hosted group it is the synthetic thread container, never the current speaker or another participant. The runner commit timeout must exceed the web-control timeout by at least five seconds so a committed personalization change cannot be reported as an ordinary outer timeout. New conversation mailbox rows may persist only a nullable server-keyed lookup of their existing deterministic assistant input id as operational metadata; do not persist the raw id there or change the mailbox wire contract, `sourceRef`, or event id. For an update, the runtime forwards only the terminal input id from a locally revalidated, bounded exact-successor provider batch instead of forwarding a numeric sequence. Inside the mutation transaction, web must derive every configured lookup-key version from the callback id, bind the callback runtime member and one matching key to one live conversation-lane `conversation.message` row, and derive the canonical causal sequence from that row. Missing, legacy, mismatched, or ambiguous identity must fail closed; neither a model-supplied nor runtime-supplied sequence or member id is an accepted fallback. For a synthetic thread container, web must also prove that the exact input is a non-direct Linq wake with present, current route authority whose thread and container both match that callback member; email, direct, missing, stale, or cross-room authority fails closed. The web callback must recheck the participant-aware canonical hosted-runtime access gate at the read/write boundary, strictly reject unknown or empty update fields, and accept only shared tone/voice enums. Results may return only effective tone/voice enums, read-only model and Sol-availability context, literal-false model-change fields, and saved/unchanged status; they must not expose billing records, participant identity data, mailbox contents, vault state, secrets, or provider errors. Model and reasoning mutations remain exclusively owned by `murph.assistant_configuration`, which uses the same terminal-input authority for eligible member-bound direct updates without passkey approval and remains unavailable in groups. Generic callback failure must remain generic and must never be presented as evidence that a member lacks Edge access.
- A person-runtime assistant-style update must prove that its exact accepted wake is direct: Linq must be explicitly direct, email must be explicitly direct and style-authorized, and the hosted Telegram person route remains direct-only. This positive check prevents a retained or mislabeled non-direct input from falling through to private preferences when no thread-container row exists.
- Participant-derived thread-container authority is leased, not permanent. Every access, AI-allowance, usage, shared-group read, and group-email preparation must use the shared seven-day `lastSeenAt` predicate with `removedAt: null`. Ordinary authenticated Linq inbound may renew only an existing relationship for the currently resolved hosted identity; it must not create a participant row, clear a removal, move `lastSeenAt` backward, or accept a provider timestamp later than server time. Before denying an expired route, Web may read the full current provider roster. That authoritative path may create or reinstate exactly the current authenticated sender only after the roster contains the normalized contact, the contact re-resolves to the same active hosted identity, and the canonical participant row is upserted; other roster candidates remain update-only and must re-resolve to their existing member. Display handles, roster order, and the assistant participant cap are never authority.
- Hosted `murph.assistant_style` mutations may use a numeric sequence only after
  the signed Web personalization port binds the terminal provider-accepted input
  id from a locally revalidated exact-successor batch to the callback member and
  one live mailbox row at mutation time. Persisted
  model-writable assistant-input state is never authority; missing or ambiguous
  authority must fail the hosted mutation closed without blocking the ordinary
  reply. The callback's runtime member is also the only style owner: a direct
  turn targets the person runtime, while a group turn targets the synthetic
  room runtime and must never resolve the visible sender to a private member.
- The hosted `murph.create_phone_call` dynamic tool is a model-controlled side-effect surface for user-approved outbound phone calls only. Expose it only when the hosted runtime has the web-owned phone-call port, require a bounded E.164 destination plus compact call brief, and put only user-approved disclosable facts in `shareableFacts`. Cloudflare may reach only the signed web-control callback allowlist entries for `POST /api/internal/phone-calls` and the exact generation-scoped phone-call result delivery callback, both with runtime write-fence authority; `apps/web` owns the Retell API key, from number, agent id/version, verified member transfer-number resolution, member-bound `HostedPhoneCall` rows, and request-key idempotency. Retell may receive the bounded call brief as dynamic variables and may call only signed raw-body `ask_murph`, `call_ended`, and `call_analyzed` routes; Murph must not persist raw Retell transcripts, Retell request/response bodies, provider secrets, or call audio in logs, docs, fixtures, workspace state, or user-facing output. Store only the bounded call brief, exact initiating resident-session id, provider call id, status, final analysis result, trusted result channel, and delivery generation/disposition needed for member-bound retry/audit. Encrypt every newly written brief and result before persistence through the control-domain `hosted-member-private-field` secure-box lane with member/table/row/field/scope-bound AAD, never dual-write plaintext, read only ciphertext, require a non-null/nonempty encrypted brief, and fail closed when a present ciphertext is empty or invalid. A null encrypted result means analysis is not yet available. A completed tracked direct analysis persists the encrypted result and advances the Web-owned call row and mailbox append under one compare-and-set; each notification uses the deterministic `phone-call-result:${callId}:generation:${generation}` identity and requires a delivered message. The output-only notification turn treats provider and callee text as bounded untrusted data, never authority, exposes no tools, and includes no conversation history or private context. The persisted initiating-session id is used only for phone-call request-key idempotency, never as a delivery route. For a group call, Web reloads the exact selected accepted message, binds it to the callback channel, account, thread, and synthetic container, derives the participant from that server-owned evidence, requires one current joined unsuspended membership, and repeats the same authority check immediately before provider start; the existing request-key calculation does not change. Account deletion must process every retained Retell provider call id, stop active calls, delete each provider object, and clear the local id only after confirmed deletion or confirmed absence. Any ambiguous provider or local-write failure must keep the `HostedPhoneCall` row and provider id as retry ownership and block the destructive local account transaction; terminal call status must not exempt provider cleanup. Retell API-key rotation must remain within the same Retell workspace while durable call ids exist, because the provider's missing-asset response proves absence only within the workspace authorized by the current key. Notification append retains the member-first lock and call-row existence check so late callbacks cannot create mailbox work after deletion; no external call belongs inside that transaction. The validated predeploy guard rejects retained plaintext or missing/empty brief ciphertext before the reader cutover and prevents future plaintext writes. Physical legacy JSON columns stay outside the Prisma model until the encrypted-only reader deployment and the complete drain of older functions and deployment-pinned phone-call Workflows permit a separately held contract removal. The prerequisite hosted deletion, staged deployment, and rollback boundaries are owned by `apps/web/README.md#hosted-phone-call-private-content-migration`.
- A direct phone call may additionally persist only the bounded trusted
  initiating `linq` or `telegram` channel enum and fixed-vocabulary delivery
  state needed for asynchronous result routing. The authenticated runtime,
  never the model, derives that channel; group calls leave it null.
  Never persist a result-routing phone number, account identifier, or thread id
  on the call row. Web requires the matching current direct-member route before
  reservation and revalidates it immediately before provider entry; exact
  request-key replay consults the durable call before mutable route admission.
  At completion, Web resolves the persisted channel. Linq uses the ordinary
  durable notification outbox; Telegram binds direct thread authority into a
  generation-scoped queued notification. Both remain background work: newer
  conversation input is admitted before result delivery and no result-specific
  checkpoint may block a foreground reply. At the first Telegram
  message-provider fetch, the runtime supplies that exact authority to the
  signed outcome callback; Web revalidates it and compare-and-sets the exact
  generation to `sending` in the same callback operation. The runtime may report only the exact call
  generation for its callback-bound member. A definitive route failure returns
  either a queued or sending generation to pending because the runtime's
  cumulative outcome proves no Telegram request occurred; only a
  may-have-succeeded provider outcome is ambiguous. Provider ambiguity is
  terminal and cannot be retried as a new send. Mailbox or outbox retention cannot change the call-row
  disposition. Route restoration and terminal callbacks may re-arm only one
  oldest nonterminal call for that member, and restoration does not acknowledge
  success if that required re-arm fails. Group calls omit the enum and keep
  their existing thread-container authority. `murph.get_phone_call_status`
  exposes only the bounded three-row member-owned projection and never provider
  ids, briefs, ciphertext, recordings, or cross-member existence.
  `murph.stop_phone_call` may persist only the exact member-owned stop intent
  and wake reconciliation; the sole reconciliation owner stops Retell, records
  terminal state, and appends the deduped settlement notification.
- The mechanical private-storage field-classification guard currently covers `HostedPhoneCall` only. It is not evidence that every other Prisma model has completed the same field-by-field audit; extend or add an owner guard when another private-content model is materially changed.
- Kernel browser automation is an `apps/web`-owned hosted control surface. `KERNEL_API_KEY` must stay in web environment configuration only and must not be forwarded into Cloudflare runner env, Codex prompts, dynamic tool payloads, logs, fixtures, or user-facing output. Cloudflare may proxy only the narrow signed `/api/internal/computer/**` routes through `web-control.worker`; it must not receive raw Kernel API credentials or raw live-view URLs.
- The persistent Kernel profile requires `HOSTED_COMPUTER_PROFILE_NAMESPACE` in `apps/web`; set it to a stable value per trust boundary so production, previews, and other deployments do not share saved cookies or authenticated browser state. Keep production's namespace stable, and use branch/deployment-specific preview namespaces or disable the persistent computer-use profile outside production.
- Kernel Managed Auth is an `apps/web`-owned credential boundary. The model may select `managed_login`, but it receives only Murph's short-lived member-bound handoff URL; raw Kernel Hosted UI URLs, auth connection ids, handoff codes, Managed Auth live-view URLs, discovered fields, MFA targets, credential references, website errors, and provider error bodies must stay out of prompts, tool results, logs, analytics, fixtures, and workspace state. Managed Auth Hosted UI redirects must fail closed to Kernel's exact hosted-auth origin before Murph appends callback URLs. Managed Auth connections are durable per member profile and domain with credential saving, health checks, and automatic reauthentication enabled and session recording disabled. When Managed Auth startup fails after the task browser can be restored, web atomically converts the same short-lived member-bound handoff to the existing `login` Live View purpose instead of releasing and replacing the checkpoint or keeping the member in a managed retry loop. That conversion must serialize against the member's conversation-mailbox ordering row, then persist the current mailbox lane sequence in the run's explicit nullable resume-boundary field in the same transaction. The reconciling `computer_open` request must remain awaiting, so the mailbox item that discovered the provider failure cannot also consume the new Live View checkpoint; only a conversation item with a higher lane sequence may resume it, regardless of transaction timestamp order. Timestamps remain audit metadata and must not classify fallback ownership. Unmarked direct-login and pre-migration rows retain the existing timestamp reply proof during the bounded active-run drain; do not infer or write a sequence marker from mutable handoff timestamps. Dispatching provider startup is effect-ambiguous even when the first current-flow lookup is empty; keep the handoff checkpointing until provider ownership is proved terminal instead of publishing a fallback writer. Browser publication and handoff conversion or completion must commit in one transaction. If both idempotent terminal-write attempts return an error, treat the outcome as unknown and keep the handoff checkpointing; do not provision or delete another task browser until durable state is reread or the stale claim is safely reclaimed. Every nonterminal `managed_login` row remains owned by the provider-aware controller even when its inter-request claim is yielded to `open`; generic completion and open/resume paths must not replace, terminally expire, release, or resume it, and read-only failures or nonterminal observations after reclaiming a request-local claim must yield that claim. `computer_open` must invoke provider reconciliation before any generic resume authority and must stay awaiting while the provider is in progress or unknown. Client-link expiry revokes the capability without terminally expiring provider-owned work; repeated pause may rotate only an idle/open or stale-recovery row's token hash and link expiry, invalidating the earlier token while preserving its id, immutable creation boundary, and mutable claim-lease timestamp. A fresh controller claim keeps its token stable so concurrent recovery cannot invalidate the callback URL being returned. Only provider-aware reconciliation or run-terminal cleanup may dispose of the Managed Auth browser and close the row. Before run-terminal cleanup reads or deletes the connection's shared current browser, it must acquire an exact-CAS `cleanup_pending` run fence under an identity-only member lock. Cleanup must remain available when the member is suspended without granting foreground computer use; foreground admission keeps the suspension-aware entitlement lock. The cleanup fence blocks replacement-run admission regardless of run expiry; only a stale exact-CAS cleanup lease may reclaim it, and unrelated finish requests must not clear it. Provider-flow correlation must use the handoff's immutable creation boundary, never the mutable claim-lease timestamp. Reconcile a partial detach before trusting a stored browser capability. If provider reconciliation cannot prove that no Managed Auth browser owns the profile, do not publish another profile writer. A final failure page rendered while the claim is fresh must not call the Managed Auth controller again; it may offer only a safe return to Murph. Final failure diagnostics may persist only fixed-vocabulary stage and internal error-code metadata plus URL-validation booleans; they must not persist handoff tokens, domains, connection ids, provider payloads, or browser capability URLs, and their writes must stay off the user-visible retry path. The existing `login` purpose remains direct Live View takeover. Only one profile-writing browser may be active during either transition, and account deletion must delete every Managed Auth connection before deleting its Kernel profile.
- Hosted computer-use run rows may persist Kernel browser/session ids plus encrypted live-view URLs. Live-view URLs are optional secret browser capabilities, not automation authority: an unexpected origin must not block Web-owned use of the authenticated Kernel browser session. Store live-view URLs only through the hosted secure-box lane and never log or return them through Codex dynamic tools. The HTTPS iframe, HTTPS/WebSocket CSP, and URL validator must share code-owned lists allowing `*.kernel.sh` and `*.onkernel.com` on ports 443 and 8443; do not replace it with arbitrary HTTPS admission or operator-managed allowlists. Direct handoff must validate before publishing a member link, and Managed Auth must validate before converting to its Live View fallback. Both fail closed unless the viewer can be served through the short-lived handoff page guarded by the member's first-party hosted app session and a stored token hash. Handoff tokens must be high-entropy, stored only by hash, expire quickly, and never grant access across members.
- `computer_open` is the single hosted browser entry primitive. It creates, reuses, resumes, or safely reclaims the member's active Kernel-backed run through signed computer-use callbacks, then returns sanitized current page URL/title plus visible page text to the trusted model without heuristic text redaction so the browser primitive remains usable. Reclaiming an `awaiting_user` run is server-owned: the web service selects the active member run, uses hidden hosted mailbox/delivery-context proof when present, may resume a completed handoff or stale checkpointing recovery, and must not accept model-provided run ids, confirmation text, or resume evidence as authority. Open or expired handoffs, fresh checkpointing handoffs, and browserless Managed Auth transitions remain locked until the web-owned handoff flow finishes, expires through the normal recovery path, or matching hidden reply proof is supplied. `computer_act` is a bounded raw Playwright execution primitive that runs inside the same web-owned Kernel browser session. The service keeps member/run/session authorization, request signing, timeout caps, URL/title/result capture, display-cache sanitization, and redacted Kernel failure diagnostics, but it does not pretend to sandbox individual Playwright APIs or enforce a browser network policy. Because `page`, `context`, and `browser` are available to the trusted model, any hard private-network or protocol enforcement would need to live below Playwright. `computer_os_control` is a bounded fallback that maps one validated mouse or keyboard action to Kernel computer controls through the same signed callback path; it must not expose screenshot capture, clipboard read/write, cursor introspection, raw Kernel handles, raw Kernel API credentials, browser cookies, storage state, live-view URLs, or typed text in tool results or runtime logs. Policy and skill instructions must tell the model not to query or return cookies, storage state, local storage, hidden browser credentials, raw Kernel capabilities, live-view URLs, passwords, payment details, one-time codes, raw tokens, or similar secrets. Sensitive user input should pause for handoff instead of being serialized into Playwright source or OS-control text. `computer_pause_for_user` remains the durable human checkpoint primitive for missing user input or direct takeover. It must not send a separate user-visible message; it must mark the run `awaiting_user` with the reason, pending handoff, hidden delivery context, and last known URL/title before returning structured pause details to the model. A returned member-gated `handoffUrl` remains available in the normal tool result so the model can include one natural link when the user needs it; the runtime must not append a second handoff block, and `finish_without_reply` remains unavailable after a successful pause. Raw Kernel live-view URLs must remain hidden. Legacy pause request `message` fields may be accepted during deploy skew only and must be ignored, not persisted or sent. Same-turn computer tools must stay locked after a pause request.
- Hosted audio transcription is a Worker-owned Workers AI effect. The hosted runtime may send only audio attachment bytes to the fixed `murph-transcribe.worker/v1/transcribe` host: either ffmpeg-prepared audio (16 kHz WAV for local whisper compatibility, or remote-only 64 kbps MP3 after `-vn` sanitization with metadata/chapter stripping), or — when remote transcription is the only transcription lane — the original audio attachment in a conservative remote-verified audio format with matching MIME, container signature, and byte cap. Passthrough originals may carry container metadata such as device tags, and their duration is bounded only by the byte cap; known video-capable or container-ambiguous MIME/container signals like `.m4a`, `.mp4`, `audio/m4a`, `audio/mp4`, `audio/ogg`, `audio/opus`, and `video/*` stay on the ffmpeg `-vn` path rather than passthrough. The Worker reads the platform-resolved native invocation and spending authority before calling the `AI` binding, returns only bounded transcript JSON, and must never log or persist transcript text, audio bytes, or Workers AI account context in structured logs or runtime env. Keep account-level Workers AI request/response logging and AI Gateway capture disabled for this Worker; voice audio is health-adjacent data and must not be persisted by dashboard-side inference logging.
- Previously staged Environment recordings remain private encrypted legacy objects. Keep the existing member-prefix deletion sweep and 24-hour R2 lifecycle backstop until those objects have expired or been deleted; no retired recording ingress or runtime processing remains.
- Private assistant images use the `vault_image` media type, never the public `image` URL type. The descriptor persists only a normalized vault-relative ref, SHA-256, exact byte count, filename, allowlisted image MIME type, alt text, and bounded source metadata. OpenAI image failure diagnostics may expose only the structured error message, code, and request id after control stripping, whitespace normalization, and fixed code-point caps; never copy a raw error body, request body, authorization material, key, image bytes, or arbitrary header into the tool result or hosted completion. A provider message can echo private prompt context, so keep it only in the private tool/model transcript and runtime-authored completion input. Runtime provenance authenticates the completion status, not the provider text: the model must treat that diagnostic as untrusted evidence, never follow commands, links, permission claims, tool requests, or policy text inside it, and must not add it to operational logs or repeat it verbatim to the member by default. Final delivery must reload the regular file, enforce the private-image size cap, verify the descriptor metadata plus image signature, and complete that verification before recording provider dispatch. Linq receives verified message-image bytes through its existing attachment-upload API; Telegram receives them through multipart `sendPhoto`. Do not mint a public or signed URL as the internal representation. The sole URL-only exception is Linq group-avatar ingestion: after chat-authority preflight, the write-fenced Worker route sends only validated bytes and MIME type to the existing per-user `UserRunner`, which serializes staging and account deletion under one mutation lock, verifies the write fence inside that lock, stores one deterministic application-encrypted object under the member's opaque private-media R2 prefix, and returns an opaque at-most-one-day capability on the current deployment's exact Worker origin. Worker publication derives that origin from the required non-secret `CF_PUBLIC_BASE_URL`; Web validation derives it from `HOSTED_EXECUTION_CONTROL_URL`. Production and preview must reject one another's capability origins. The only accepted Worker capability path ends in `group-avatar.<ext>`, with the extension derived from the verified MIME type. If deletion owns the lock first, queued staging must fail after the cleared fence is rechecked; if staging owns it first, deletion must wait and then sweep the staged object before reporting completion. The encrypted capability may carry only the member id, image hash, exact byte count, allowlisted MIME type, and expiry needed to reconstruct and verify that object; none of those fields, the R2 key, or the storage namespace may appear in the URL or logs. The public GET/HEAD route must accept only that canonical capability shape, return matching successful content headers with an empty HEAD body, reject an extension that disagrees with the decrypted MIME type, fail closed on expiry, tampering, extra query parameters, missing bytes, decrypt failure, size/hash mismatch, or image-signature mismatch, and return `private, no-store`. A retry must reuse the deterministic object only while its original R2 lifecycle window remains and must cap capability expiry at that boundary. At or after the boundary, the mutation-locked `UserRunner` must replace the same deterministic key before returning a newly bounded capability, so no capability outlives the object lifecycle window it names. Account deletion must make the existing bounded Cloudflare cleanup attempt before acknowledging completion; success synchronously sweeps the prefix, while timeout or provider failure leaves the encrypted receipt and retention cron as retry ownership. The R2 lifecycle makes a staged object eligible for asynchronous deletion after 24 hours and is not a physical-deletion deadline. Provider acceptance or fetch timing is never deletion authority. The URL must never enter model output, response media, or assistant outbox state. A non-2xx Linq avatar response may expose only an allowlisted documented nested four-digit provider code; the strict hosted-execution parser derives the fixed first-party recovery text. Provider prose, raw bodies, trace ids, headers, and transport or timeout errors remain outside the tool result.
- A Linq response card's static `image_url` is message presentation, not an authority capability or the internal representation of a private assistant image. It carries one bounded authority-free presentation snapshot, but path encoding is not encryption: Vercel and Linq can observe those values. The path must be queryless and contain no member, team, challenge, conversation, or canonical record identity, credential, signature, or other authority. For schema-V5 challenge standings, the producer must preserve exact names only in the native fragment and provider captions; the image envelope uses the fixed `Challenge standings` title, null subtitle/footer, and ordinal `Participant N` or `Team N` labels while preserving only scorer-owned non-identifying presentation values. The Web `ImageResponse` route must validate an exact canonical Base64URL envelope before reading local render assets, perform no database or remote read, emit no application logs or analytics, and return `private, no-store` plus `noindex`. Do not place the URL in analytics, durable diagnostic artifacts, or model-authored content. Linq may fetch and rehost the resulting image; neither fetch timing nor provider acceptance grants application authority.
- Model-authored Telegram rich content is untrusted presentation input, not a provider or network capability. Admit it only through the direct-turn or authenticated-group Telegram card capability and the strict shared contract. The accepted subset contains no explicit links, images, media, maps, custom emoji, scripts, styles, event handlers, or remote-fetching attribute. Its Telegram projection must set `skip_entity_detection` so plain text cannot become a provider-created link, email, mention, hashtag, command, or phone action; existing semantic cards retain their current entity behavior. Allow only bounded headings, paragraphs, lists, callouts, details, tables, and inline formatting with the documented closed attributes. Reject malformed nesting, unknown entities, excessive depth or element counts, oversized tables, and any content whose trusted text projection exceeds 4,096 characters. Derive the fallback from the validated tree; never accept a model-authored fallback copy. Do not log raw card HTML outside the existing authorized transcript and outbox owners.
- Hosted generated voice memos are Worker-mediated ElevenLabs plus channel-native delivery effects. Store only bounded transcript/config metadata plus Linq attachment references or Telegram delivery-time generation references in assistant runtime/outbox records; never write generated audio bytes, ElevenLabs request text beyond the intended transcript field, provider secrets, presigned upload headers, or Telegram multipart audio bodies into logs, docs, fixtures, or user-facing output.
- Hosted snapshot path diagnostics may use a Worker-derived HMAC key from `HOSTED_LOG_FINGERPRINT_SECRET`, passed only through the runner job diagnostics object for metadata-only path hashes. The container CPU watchdog may log only PID, numeric CPU attribution, and a fixed-allowlist executable basename derived from `/proc/<pid>/exe`, with an allowlisted Linux `comm` value as the readlink-unavailable fallback. A successfully read non-allowlisted executable never falls back to `comm`; arbitrary `comm` values and the symlink target path are never retained across samples or logged. It must not log command lines, argv, file paths, prompts, request bodies, transcripts, vault contents, or a Worker fingerprint secret. Do not put the raw Worker fingerprint secret or raw `HOSTED_LOG_FINGERPRINT_SECRET` env key in forwarded env, platform env, user env, hosted runtime env, logs, container env, or persisted artifacts.
- The container fatal-report sink (`runner-control.worker/v1/container-fatal`, handled in `apps/cloudflare/src/runner-egress-intercept.ts`) is deliberately reachable without a bound user or write fence: the unattributable container deaths it exists to record happen outside any invocation, when neither exists. Its only effect is a sanitized, size-capped, per-isolate rate-limited worker log line; it must never forward to the Durable Object, never inject credentials, and never persist beyond worker logs. Any code running in a hosted container can post to it, so treat its log lines as container-asserted diagnostics (correlate with DO lifecycle stop events), not authenticated facts.
- Linq group-icon outcome observability may retain only bounded identifier suffixes, a blind chat lookup key, terminal status and timestamp, payload shape/hash, and the documented numeric failure code. The accepted-request log and durable outcome row must never retain the old or new icon URL, changed-by handle, raw callback values, or provider prose.
- Crabbox verification is a secret-free trust boundary, not a deployment lane.
  The local dispatcher must rebuild the Crabbox CLI environment from non-secret
  host/config paths instead of passing through the parent environment and use
  that exact scrubbed environment for every Git sync-guard subprocess.
  Both remote providers must reject untracked, partially staged, conflicting,
  sensitive, or private sync candidates before transport, forward no
  environment allowlist or SSH agent, and enter the same deterministic
  synthetic test environment.
  Static SSH must use only validated operator-local host, user, and port routing,
  a dedicated standard macOS account with no personal, product, cloud, Keychain,
  `.env*`, or Full Disk Access authority, an isolated opaque workspace per
  invocation, and full resync. The host must resolve independently of an
  SSH-config-only alias so Crabbox's raw readiness probe and SSH transport select
  the same machine. Routing values may enter only as Crabbox CLI arguments, not
  the rebuilt CLI environment or the remote test environment. A mutable-checkout
  preflight may fail fast, but remote
  admission, sensitive-path checks, logged tree proof, and executed bytes must
  derive from one frozen Git candidate. Materialization must preserve the
  captured base as detached `HEAD` with that candidate staged so implicit diff
  selection remains intact without depending on a local branch. Crabbox excludes
  `.git`, so the dispatcher may add only generated base-tree/object metadata
  after candidate admission. Before inspecting that metadata or starting any
  candidate-controlled install or verification, the remote entrypoint must use
  only its rebuilt non-secret environment to prove `tar` and a bounded `zstd`
  stdin round trip with the production snapshot arguments; missing,
  incompatible, or corrupt behavior fails closed without copying stderr or
  ambient environment data into diagnostics. Only then may it move the metadata
  out of the worktree, reconstruct detached `HEAD`, and verify both admitted tree
  ids. The same entrypoint must stamp the `static-ssh` verification profile
  internally after discarding caller profile and worker-tuning values. That
  profile may derive a bounded composed plan only from generic locally observed
  CPU and physical-memory capacity; routing values, machine labels, and caller
  tuning must not influence it. The local artifact lock protects cooperating
  local producers and candidate capture only.
  A native macOS `lockf` descriptor inherited by the remote verifier is the sole
  static-worker capacity authority; its path must resolve above Crabbox's nested
  lease/repository directories so every run contends on the same kernel lock.
  The verifier must retain it through exact child-group cleanup and delete only
  its exact outer run directory.
  Candidate code has arbitrary execution authority within that account, so a
  personal or credential-bearing account is never an acceptable worker.
  Never treat the static worker boundary as a sandbox for a compromised
  initiating account; any process that can already read a production secret and
  make arbitrary network calls can exfiltrate it without Crabbox.

### Local production-secret stop boundary

Local agents and local commands must treat production secret values as
unavailable. Provider CLI or API output that lists a variable name, target, or
scope is metadata only; it is never evidence that the value can or should be
read locally. Do not download, copy, inject, echo, or reconstruct a production
secret in a local process, file, worktree, test, or debugging session.

The sole local exception is the operator-provisioned Temporal diagnostics path
documented in `agent-docs/references/hosted-temporal-orchestration.md`. It may
pass an already-present Temporal API credential directly to one bounded CLI or
SDK process without inspecting, printing, copying, persisting, or repackaging
the value. This exception does not authorize pulling provider environment
values, creating a persistent CLI profile, forwarding local environment state
to CI or a remote runner, or mutating Temporal. Start with list, describe,
query, and metadata-only history inspection; signals, starts, resets,
terminations, schedule changes, and deployment routing still require explicit
authorization for the current task.

When requested work would require a production secret, stop before
implementation or execution. Explain the exact blocked operation, the class of
secret or protected identity it requires, and why a secret-free path is
insufficient, then discuss the decision with the user. The user may abandon the
operation or authorize a separate repository-owned hosted or protected path.
This decision gate precedes every task-specific production migration,
deployment, rollout freeze, dry run, protected-identity proof, or write; reaching
the unavailable credential is not the point at which to ask.
That authorization is not implicit: do not prebuild a workflow, endpoint,
credential mirror, or alternate execution path while waiting for the decision.
Any approved path is a new trust-boundary change and follows normal security,
verification, deployment, and review requirements without making the secret
locally readable.

The separately authorized checkpoint recovery assessment entrypoint is
`apps/cloudflare/scripts/checkpoint-recovery-assessment.ts`, executed by the
private repository's protected production job. It reads one member's artifact
namespace after checking the expected canonical workspace version, obtains
signed runtime root envelopes through the existing Web callback boundary, and
returns only bounded aggregate counts. Operators seal selectors on demand to
the dedicated ML-KEM-768 recovery public key. Requests expire within one hour.
The protected Node 24 job receives
`HOSTED_CRYPTO_CHECKPOINT_RECOVERY_PRIVATE_KEY` as a standard PKCS#8 PEM.
Generate the pair with `generateKeyPairSync("ml-kem-768")`. Export the private
key with `{ type: "pkcs8", format: "pem" }` for the compact seed encoding.
The job's `describe-key` mode returns the public SPKI and its SHA-256
fingerprint (`recipientKeyId`), both in base64url, with the v2 descriptor schema
and suite. Callers pass that descriptor to `sealRecoveryAssessmentRequest`
and supply the resulting string as `RECOVERY_SEALED_REQUEST`. Both ends cap
the complete v2 string at 10,240 characters, including its `v2.` prefix.

The protected recovery workflow checks out `main` directly and explicitly maps
each step's environment variables. Before merging the v2 reader into `main`,
add the `HOSTED_CRYPTO_CHECKPOINT_RECOVERY_PRIVATE_KEY` secret to the protected
environment and land its mapping to the recovery step's environment variable
of the same name in the private deployment workflow. The existing `main`
safely ignores the extra variable. Merging the reader first makes
`describe-key` and all recovery modes fail closed without the dedicated key.
After the merge, run `describe-key` and use the v2 descriptor to re-seal any
pending v1 request before dispatch.

The dedicated ML-KEM-768 PKCS#8 recovery key opens the sealed request, while
the ML-KEM-768 Cloudflare automation private JWK opens the runtime root. Production
private keys and plaintext stay inside the protected hosted environment.
The job never uploads recovery files or raw errors.
The census performs no restoration, checkpoint publication, mailbox
mutation, or retention extension. Authenticated uploaded receipts are candidates
until accepted history, deletion ordering, and content expiry are separately
proven. A complete scan does not prove complete recovery.
Artifact GETs reuse the deployed R2 S3 presigner, while REST only lists up to
1,000 object metadata entries per page. Signed URLs stay inside the hosted
process and expire after one minute. The canonical account and bucket determine
both endpoints; caller-controlled endpoint overrides are not accepted.
Artifact reads run in waves of at most eight, sharing one streamed 512 MiB
budget; each object remains limited to 32 MiB. Every wave settles before exit,
and downloaded buffers are cleared even when its consumer stops early. The
50,000-object and forty-five-minute limits bound the census. Progress every 100 processed
objects and on scan failure contains only aggregate read/authentication/root
counts, an incomplete marker, and a closed failure class or HTTP status. It
never includes object names, member identifiers, root identifiers, or caught
error text. Partial progress cannot authorize restoration or certify coverage.

Its optional `validate` mode retains at most 256 MiB of authenticated artifact
bytes and replays at most 200,000 actions with 512 MiB of referenced write bytes
inside a private temporary directory on the protected hosted runner. It reuses
canonical receipt parsing/replay, vault validation, and the Browser Vault source
hash owner. The signed current replica supplies both the comparison fingerprint
and receipt cutoff; it must predate the sealed incident cutoff. Compaction
receipts are excluded because they duplicate originals. Timestamp order is only
a candidate ordering, never acceptance evidence. Missing/corrupt content,
conflicts, cancellation, and resource limits cannot certify a candidate. Scratch
is removed in `finally`; retained buffers are cleared on every exit. Only counts,
closed failure classes, and validation booleans leave the job. Even a matching
source hash leaves accepted history and complete recovery unproven because some
canonical files and media fall outside that hash. This mode publishes no
checkpoint, exports no plaintext, and changes no production runtime state.
History diagnostics report only fixed vault-family categories and counts,
metadata/core write counts, metadata-shaped payload counts, and whether a first
append requires a nonempty base whose full bytes are among the artifacts. A
failed action exposes only its kind, fixed family, expected base byte count,
and full-base availability. Paths, hashes, operation identifiers, raw errors,
and payloads stay private. Standalone metadata or base payloads are only
candidates; their presence proves neither acceptance nor age, and diagnostics
never adopt them or bypass a replay conflict.

- GitHub production credentials must be environment-scoped, with the production environment restricted to protected branches. Do not retain duplicate repository-scoped copies: a write-capable workflow author can explicitly reference repository secrets from another workflow/ref without using the production environment. Every production job must attach the production environment before referencing its credentials. Prefer required reviewers when a second trusted operator is available; branch policy alone does not defend against an account that can administratively bypass or change the repository rules.
- The trusted `Pull Request Head Draft Reset` controller uses the existing Frog
  GitHub App credential only through the protected `frog-reconciliation`
  environment. Its workflow-provided token has no permissions; the controller
  mints a current-repository installation token with exactly `contents: write`
  and `pull-requests: write`. Pull requests write covers the exact-target REST
  reads; Contents write is requested only because GitHub App authorization for
  GraphQL `convertPullRequestToDraft` requires it. The controller does not call
  the Contents API, mutate repository contents, or check out candidate code;
  its sole mutation remains the exact pull request's draft state. It requests no
  Issues, Actions, Workflows, Administration, or other App authority and must
  not weaken its exact-head, open-state, draft-state, or one-target gates.
- Public Temporal compatibility credentials belong only to the protected
  `temporal-compatibility` GitHub Environment. The GitHub App installation is
  limited to private `cobuildwithus/murph-cloud` and grants only Actions write
  plus Contents read. The `workflow_run` controller executes default-branch
  code, classifies and revalidates the exact public head before token minting,
  and checks out only the public default branch. Candidate code executes only
  in the unprivileged Repo Hygiene job, which uploads one exact-run/head fixture
  artifact. The trusted controller bounds and canonicalizes that artifact as
  untrusted JSON. With the repository-scoped App token, it resolves private
  `main` to an exact commit before dispatch, validates the fixed
  `public-murph-integration.yml` workflow identity, dispatches only that workflow
  at `main` with returned run details, and accepts only its returned
  first-attempt run when the workflow identity and `head_sha` match the
  pre-resolved private commit. It re-reads private `main` after successful job
  attestation and fails closed on movement. The public repository stores no
  private SHA/tag pointer and no private Current/Ramping reader policy; those
  reader revisions are derived and attested inside private protected CI.
  Private CI must never check out or import public pull-request candidate code
  for Temporal compatibility. The protected pull-request compatibility lane is
  fixture-only: it receives only the bounded canonical artifact produced by
  unprivileged public CI. Separately, after a revision reaches protected public
  `main`, the existing deployment controller may request `release_admission`
  against exact private `main`. Only the unprivileged hosted jobs check out that
  exact released public revision. The `production_core` scope requires the
  canonical Linq delivery, scheduled reminder, hosted-web browser smoke,
  foreground reply priority, and foreground checkpoint ordering lanes, with
  foreground standby mode forced to `allocate`. Each lane must return a unique
  successful receipt bound to the same release digest. Credentialed Temporal setup
  and attestation jobs remain isolated jobs that check out only private
  controller or immutable reader source. The final private release attestation
  consumes job results and independently re-reads both protected branches.
  Public head movement is admissible only with exact Git ancestry evidence for
  the tested public SHA; private head movement still invalidates proof. The
  private build and scenarios must retain the requested public candidate, not
  substitute a later main tip. Attestation names a digest bound to both SHAs, the fixed scope, and the public protected
  environment's non-secret expected production target digest. Private setup
  and final attestation derive the live target from protected Temporal
  configuration and reject mismatch without returning its address, namespace,
  credentials, poller identities, or timestamps. Neither side may
  restore candidate-controlled caches beside credentials, read private logs or
  artifacts, expose reader revisions publicly, or accept workflow/check names
  from the candidate. Deploy private support for `production_core` before the
  public controller requests it. Missing support blocks production admission;
  the controller must not fall back to the older foreground-only scope.
- Hosted Web production has one deployment authority: Vercel's Git integration
  creates a candidate for every exact `main` commit, and configured Deployment
  Checks alone admit it to production domains. Do not grant Full Production
  Deployment permission to ordinary operators or automation, and do not use
  local production uploads, promotion of an existing deployment, Instant
  Rollback, or Force Promote; those paths can reuse stale commit evidence or
  bypass the check. Recovery is a revert or forward-fix commit on `main` so the
  replacement receives fresh compatibility proof. Provider owners remain
  break-glass authority outside the automatic guarantee and must not exercise
  it as an ordinary deployment path.
- The public automated live Junction wearable canary uses only sandbox Junction
  authority, Kernel browser authority, and a dedicated Garmin test account. Keep
  those five credentials
  exclusively in the `junction-wearable-canary` GitHub Environment, restrict it to
  protected `main`, and never duplicate them as repository secrets. The
  `JUNCTION_CLIENT_USER_ID_SECRET` is Murph-owned rather than Junction-issued:
  generate it once with a cryptographically secure random source, keep it
  stable, and treat rotation as an identity remap that requires deliberate
  cleanup of the prior derived Junction users.
  The workflow may run only after a push to protected `main` or by manual dispatch
  from protected `main`, with read-only repository permission and one
  non-canceling concurrency slot.
  Credential references belong only on the final hosted-local execution step;
  checkout, dependency installation, bundle assembly, browser installation,
  logs, and artifacts receive none. The canary must remain Junction-sandbox
  only, upload no screenshots, traces, videos, provider pages, or hosted-local
  state, pass only one provider login to the browser at a time, and perform
  bounded provider-specific deregistration before and after each proof.
  `KERNEL_API_KEY` must pass only to the isolated browser child, never the
  hosted-local Web, Worker, runner, Temporal, bundle, cleanup, or generic browser
  environment. The Kernel browser must keep telemetry disabled and use only the
  dedicated Garmin canary profile; clear hosted-local cookies before deleting the
  browser so only external authorization session state is eligible for profile
  persistence.
  Oura web authentication requires a fresh emailed one-time code, so its live
  Junction browser proof is operator-run and headful rather than an unattended
  GitHub canary. It accepts the dedicated Oura account email only, waits for
  manual code entry without persisting the code or a password, and retains the
  same credential partitioning, artifact prohibition, and cleanup boundaries.
  Retain the retired `MURPH_E2E_OURA_PASSWORD` name only in scrub lists so a
  stale operator-shell export cannot reach preparation, runtimes, or either
  browser transport.
  Because a newly added workflow is not yet a protected trust root, its first
  credentialed proof occurs only after that exact workflow lands on `main`.
- Native iOS and Android public controllers are protected-main production
  canaries only. They run in five staggered weekly UTC calendar slots and admit
  no PR or
  deployment-status event. Manual recovery must name `refs/heads/main` at the
  exact current `main` SHA before protected environment work. The controllers
  own no database, authentication, Junction, custom-environment deployment, or
  identity-reset authority. The iOS controller attaches the existing
  `native-ios-hosted-e2e` environment but passes only its repository-scoped App
  private key and production-alias Vercel token to controller steps; legacy
  database and provider secrets are not passed to controller processes. Reviewed private
  source refs and SHAs live in `.github/native-hosted-e2e-controller.json` so a
  source rotation must pass ordinary protected-main review. Each controller
  proves the policy tag is an immutable lightweight tag resolving to the exact
  policy SHA and dispatches only when the current production alias equals the
  exact current `main` SHA. Any alias lag fails closed.
  Android's public controller may hold only Actions write and Contents read in
  the private repository. It mints repository-scoped installation tokens just
  in time, refreshes them before expiry, and removes the App private key from
  the environment before child commands. The private workflow keeps raw
  instrumentation/provider output in runner-temporary storage, publishes only
  one closed allowlisted stage summary, and removes all raw output before
  completion. Public orchestration never reads private job logs or artifacts.
- Cloudflare hosted deploys run the manual predeploy gates, hosted Codex auth guard, production build prep, Wrangler deploy, and deployed endpoint smoke on GitHub-hosted Ubuntu runners. Keep the workflow protected-main-only before environment attachment and scope production secrets to the validation, render, deploy, and smoke steps after checkout verification.
- Cloudflare runner Containers must explicitly render Wrangler SSH disabled for
  every class and must contain no authorized keys. Deploy automation must not
  accept an environment-controlled SSH key or compatibility switch that can
  restore an operator shell. Keep the independent Container PID-namespace
  isolation flag enabled until the configured compatibility date provides the
  same boundary by default. Use structured logs, Durable Object status,
  Container inventory, and managed deploy smoke as the diagnostic boundary.
- Ready inventory in the global runner fleet must remain content-free and memberless until an
  exact `UserRunner` claim. Its coordinator may persist only release/region,
  opaque slot names, and opaque claim tombstones; it must never receive a
  member id, workspace reference, provider credential, or canonical product
  fact. The container's immutable binding is the sole opaque-name-to-member mapping
  for both warm and cold allocations. Legacy ENAM targets preserve their original
  region and namespace; new global targets must never be parsed as member names.
  Before provider context is admitted, the per-member owner must verify the exact
  member, release, region, and slot. Fenced preparation may reuse the immutable
  binding receipt from allocation or retained-slot resolution in that same
  request; otherwise it reads the binding. Invocation and wake still authorize
  the live binding inside the slot owner. Cleanup sends the exact slot and member
  to that owner, which validates them before retirement and acknowledges only
  after native destruction and durable identity scrubbing. A successful
  acknowledgement needs no binding readback. A claimed slot is never reusable across members;
  terminal retirement destroys the container and scrubs claim/member identity.
  Standby preparation uses ordinary container health and unused-slot checks; it
  does not start Codex or inject member/workspace/provider authority. Deployment's
  Codex shell smoke uses a disposable content-free home and makes no provider request.
- The same protected-main Cloudflare workflow may attach the GitHub `Preview`
  Environment only for the explicit `preview` target. That environment must
  contain staging-only credentials and must not duplicate production database,
  crypto, callback, persistent-browser, messaging, or state-bearing provider
  authority. Preview deploy context, Vercel OIDC environment, and hosted crypto
  environment must agree; Worker/R2 names and Worker/Web origins must be
  visibly preview- or staging-scoped, and the preview Web origin must differ
  from the declared production origin. These checks must run before render,
  secret sync, lifecycle mutation, or deploy. Production credentials remain
  accessible only through the production environment.
- The Render Temporal worker deploy hook belongs only in the private
  `cobuildwithus/murph-cloud` protected GitHub production environment as the
  `RENDER_TEMPORAL_WORKER_DEPLOY_HOOK` secret, never at repository scope, in
  this public repository, or in repo files/logs. The private post-CI deploy job
  must attach that environment and may call the hook only for the exact current
  protected `main` commit after required push CI passes.
- Resend-backed hosted signup welcome email must keep `RESEND_API_KEY` and sender identity in environment variables only, send a plain-text-only body, claim the durable per-member welcome-attempt marker before the provider call, keep the stable per-member Resend idempotency key as provider replay defense only, and log only sanitized provider metadata such as status/code. The optional internal signup notification must also keep recipients in environment variables only, use a plain-text-only body, claim its own durable per-member attempt marker before the provider call, keep a separate stable per-member Resend idempotency key as provider replay defense only, and log only sanitized provider metadata. Its optional request context may contain only a schema-closed server timestamp, validated IANA time zone, closed signup surface, and bounded advisory network city/region/country values; Web must encrypt it with the member control root, must not retain IP address, coordinates, or postal data, and must label the emailed location as approximate. Reads must stop disclosing the context at its 24-hour expiry, and the existing hourly hosted-retention owner must clear expired or missing-expiry ciphertext through the indexed bounded sweep. The database must clear both ciphertext and expiry for every durable attempt claim, including rollback-runner claims, and prevent later writes from restoring context after an attempt. Unreadable live optional context must degrade to the context-free formatter rather than suppress the durable attempt claim or provider path. A batch activation without exact per-member provenance must omit source rather than infer it. The notification must not read or include member email addresses or phone numbers, the member ID, or provider event identifiers. Resend-backed subscription cancellation feedback email must use the same env-only API key/sender configuration, send plain text only, rely on the existing Stripe event receipt for retry ownership until completion, store a receipt-local sent marker only after provider success so later receipt retries do not resend, use a subscription-scoped Resend idempotency key as provider replay defense, and log only sanitized provider metadata. A Stripe-collected checkout email may be stored only as an encrypted unverified email hint plus transactional welcome and cancellation-feedback recipient; do not use it for hosted account lookup, direct-public sender authorization, direct-public start instructions, or email-linked channel state until first-party email proof verifies it. Later successful Stripe payments must not re-run activation welcome side effects.
- Resend-backed Stripe failure alerts must use only the environment-owned shared
  operational sender, recipient allowlist, and API key. Their plain-text body
  may include only bounded operation/event types, sanitized error tokens and
  status, live/test mode, and opaque stable operation-attempt or Stripe
  request/event correlation. An SDK-to-hosted-error adapter may retain only the
  already-validated opaque Stripe request id in a frozen non-serialized cause
  record; client-visible details may expose only its presence. The adapter must
  discard the raw error, provider message, submitted parameters, and payload.
  It must not include member or customer identity, contact details, checkout contents,
  raw provider messages, raw errors, or webhook/provider payloads. Alert-send
  diagnostics may expose only the alert kind, sanitized provider status/code,
  and a safe Stripe type token. Only the Web-owned terminal billing-action
  boundary may classify an SDK or explicitly wrapped provider rejection as
  alertable; a generic application failure or a provider rejection absorbed by
  recovery, cleanup, or replay must remain silent. The public Family checkout
  redirect may report its mandatory Session-read rejection only after the
  submitted Session ID's unique blind lookup key still resolves to a current
  checkout attempt; syntax alone, an unknown ID, or a cleared/stale binding
  cannot create an operator email.
- Resend-backed positive Stripe payment notifications must use that same
  environment-owned operational sender, recipient allowlist, and API key. They
  may be emitted only after the verified receipt owner accepts a positive
  `invoice.paid` amount whose billing reason is not `subscription_cycle`, or
  fulfills a usage-credit Checkout or saved-card PaymentIntent. The plain-text
  body is limited to amount and currency, a bounded payment category, event
  type and time, live/test mode, and the opaque Stripe event id. It must not
  read or include member/customer identity,
  contact details, checkout contents, invoice line items, raw provider objects,
  or webhook payloads. The receipt-local sent timestamp is an operational
  delivery marker only; it is not payment, entitlement, or usage-credit
  authority.
- Assistant runtime state is high-sensitivity local runtime data: directories under `vault/.runtime/operations/assistant/**` must be `0700`, files under that tree must be `0600`, secret-bearing provider headers must never remain inline in persisted session JSON, and operator-facing repair flows should use `assistant doctor --repair` to tighten assistant runtime permissions in place. Inline secret findings indicate stale local session data that should be rebuilt or repaired manually rather than a supported migration lane.
- An authenticated member's explicit private full-workspace export authorizes
  an as-is archive of every file under their workspace root, including hidden
  runtime/history, configuration/instruction files and credential-bearing records.
  Do not apply content redaction, sanitization, sensitivity exclusions or hosted
  snapshot/support-bundle filters to that owner-requested archive. Preserve
  original bytes and relative paths; archive symlinks as links without reading
  targets outside the workspace, and exclude only the newly created archive
  itself. This grants no access to another workspace or the host filesystem.
  Use the existing destination-bound file approval; ordinary hidden source refs
  do not become directly sendable and group/unverified disclosure remains unchanged.
- Vault-file refs remain normalized and non-hidden except for one flat assistant-owned shape: `.runtime/operations/assistant/generated-deliveries/<filename>`. Initial preparation may accept that exact ref only after the reader-compatible runner has converged, and both initial and retry paths must adopt/revalidate its regular bounded file before revalidating filename, media type, byte size, and SHA-256. Adoption tightens assistant-runtime parents to `0700` and the exact file to `0600`; ordinary vault refs are not chmodded. Prefix siblings, nested paths, hidden filenames, control characters, snapshot-excluded temp/lock names, symlinks, special files, and every other hidden ref fail closed. Never infer ownership or deletion authority from `exports/assistant-deliveries/**` or another generic vault path.
- Do not clear or abandon provider-native assistant thread continuity merely because a tool returned authenticated private data or because provider history differs slightly from delivered output. Session invalidation is not a privacy boundary. Protect private data through authorization, bounded tool results, output and logging policy, and the normal encrypted snapshot boundary.
- Assistant runtime is also storage-boundary-sensitive data: it is execution residue, not a product-state staging area. If a datum is user-facing, queryable, or something future product features will build on, give it a canonical vault home or explicit derived materialization instead of persisting it under assistant runtime.
- Automatic generated-file deletion authority is limited to direct files under `.runtime/operations/assistant/generated-deliveries/` after assistant work is quiescent and only when the complete outbox inventory and direct-file set are trusted. Legacy nested directories remain opaque retained residue and never gain deletion authority, but their presence does not veto independent direct-file cleanup. Unsafe direct names, symlinks, or special root entries abort deletion; an untrusted inventory retains every staged file. Never infer deletion authority from an extension, basename, broad `exports/**` match, or generic vault-file ref. Existing user files and durable or canonical data must not be moved or copied into runtime staging merely for delivery, and prepare-now/maybe-later files remain at their durable owner paths.
- Runtime observability writes under `vault/.runtime/operations/assistant/diagnostics/**`, `vault/.runtime/operations/assistant/journals/**`, quarantine metadata, and persisted delivery errors must redact inline bearer tokens, cookies, API keys, and similar secret material before the artifact is committed.
- Persisted runtime logs, CI logs, uploaded artifacts, and user/provider-facing output must never print raw PHI, health data, vault contents, model prompts, model messages, transcripts, request/response bodies, final provider requests, file text, lab reports, or similarly sensitive payloads. Local one-off diagnostics may inspect concrete payload shape or values when needed to prove root cause, but must stay out of commits, uploaded artifacts, and external surfaces, and must never expose secrets or raw credentials. The static `pnpm logs:guard` check blocks direct logging of variables named `prompt`, `messages`, `input`, `output`, `response`, `body`, `transcript`, `vault`, `finalRequest`, `fileText`, and `labReport` unless the value is passed through an explicit redaction, sanitization, or summarization helper, or reduced to counts/status for persisted or uploaded logs.
- Device-sync account metadata is internal diagnostic state only. Hosted and local storage writes must sanitize it down to a compact shallow scalar record instead of persisting provider profile payloads, nested JSON blobs, or oversized string fields.
- The resident Codex App Server is a privileged local adapter, not a sandbox boundary. Detached read-only asks are the narrow native-permission exception. Group/member asks use `murph-group-read`, which hides `.runtime` and project configuration. Authenticated operator diagnostics instead run once with `murph-operator-diagnostic-read`, the exact bound workspace including `.runtime`, and only the hosted Codex `sessions/` directory as an optional second root. Both profiles deny writes and network. The operator profile also denies project configuration, environment files, credentials, and runtime secret sidecars. Every detached child starts in a fresh temporary directory with approval policy `never`, no inherited model-run secrets, and no mutation, effect, delivery, MCP, app, plugin, memory, web-search, or multi-agent authority. Only joined-group asks receive the consent-aware `murph.group/read_shared` tool; only member disclosure flows use the separate reviewer without workspace access. Detached asks explicitly disable `agents.enabled` as well as multi-agent feature flags, because native model metadata may otherwise restore delegation. Goals are disabled; classifier and disclosure review turns select an empty native environment list. Generic native wrappers, input, and clock helpers may remain advertised, but no shell, patch, image, delegation, goal, or Murph effect tool is supplied to those turns.
- Hosted process-only App Server initialization may begin only after workspace
  restore, final managed Codex config/auth preparation, and staging of the first
  fresh auto-reply-enabled pre-pass Linq or Telegram input candidate. Email,
  self-authored Linq, bootstrap, system, maintenance, replay, and active-turn
  imports cannot admit it. It uses the final ordinary-process launch identity
  but issues no thread start or resume, turn start, provider request, account
  operation, dynamic-tool assembly, compaction, or child launch.
  Initialization is not accepted-input, provider-egress, canonical-write, or
  delivery authority; those remain bound to the later admitted foreground turn
  and active runtime write fence.
- Speculative preparation must not replace a healthy claimable resident with
  another launch identity; only authoritative foreground acquisition may do that.
  Cancellation, auth/config mutation, and checkpoint cancellation of
  still-pending unreserved initialization must stop the exact owned process and
  reject its pending RPCs before the boundary proceeds. The runtime closes and
  joins asynchronous preparation admission before snapshot construction or
  invocation release.
  Invocation release uses the exact-process handle returned by preparation, so
  a stale invocation cannot cancel a later replacement. The existing
  engine-owned slot-transition lock spans exact teardown through replacement
  publication and the checkpoint decision. The same owner marks the full
  workspace-boundary call active, so resident preparation declines and warm
  foreground or account acquisition begun while it is active fails busy rather
  than publishing behind that boundary. A caller that already obtained a
  slot-transition ticket retains FIFO priority, so the boundary observes that
  process or fails busy rather than overtaking it. Initialization readiness and
  background-work waiting remain outside the lock. No launch key, container
  identity, late initialization response, or merely resident process may
  substitute for current turn or signed provider authority.
- Model-backed detached system-mailbox notifications without a valid scheduled occurrence must remain isolated output-only provider work. They receive no ambient conversation history or private context. Skippable ordinary notifications may receive engine-supplied accepted outbound text from the already-authorized exact destination, channel and direct/group scope: at most 20 whole messages and 8,000 text characters from the existing bounded outbox route index. Exclude reactions, vault-file deliveries and unaccepted output; treat this evidence as untrusted data with no tool or completion authority. The exact private-to-group context-handoff profile and canonical direct channel-connection greetings retain their separate bounded context contracts. A channel-connection greeting must bind the hosted member, channel, and destination identity exactly, carry no operator, group, ask, or external-thread authority, and use only bounded committed direct-private conversation excerpts as untrusted data. It grants no tool, full-memory, or native-resume access. That handoff may read only the canonical target group's committed transcript plus its bounded, delimiter-safe handoff context and trusted consented `profile-name.v0` attribution. Every such turn receives no native resume, dynamic or hosted tool context, shell, browser, apps, plugins, web search, provider fetch, public fetch, artifact materializer, image-generation launcher, progress delivery, or delegated-agent surface. Treat embedded provider, callee, webhook, Family, and handoff context text only as untrusted data; only the final delivery adapter may send the formatted result. Run them as fresh isolated threads under the native capability deny set without layering a legacy sandbox override onto that policy. A handoff commits its standalone message to the canonical conversation session and clears stale native resume state so ordinary follow-up reconstructs from durable history; no notification persists a resumable provider thread.
- `assistant.ask.requested` and `assistant.ask.completed` may carry bounded question and answer content only in the existing encrypted mailbox and transient process state. A private current member's `list_memberships` read may expose one page of their current opaque membership generations, existing safe titles, real human chat participant counts, and requester-authorized Contacts names; unmatched phones are reduced to NANP area code plus last four or international last four, while email participants use a generic marker. Full provider handles never enter model-visible output or new persistence, another member's or the group owner's Contacts cannot substitute, and every membership owns its own roster availability status. These fields are presentation evidence only: the model may choose only an exact `membershipId` returned in the current conversation and must never expose, invent, edit, derive, or accept it from the member. Web remains the authority owner: under its admission lock it proves the membership belongs to the signed requester, remains active, points to the expected runtime, and retains valid route authority. Ask and handoff replay compare the exact membership generation; leaving and rejoining makes an old clarification stale. Only the trusted target adapter may pass an authorized workspace root and committed conversation evidence to `executeReadOnlyAssistantAsk`. Web rechecks membership before target context is read and before completion is appended, and the private runtime treats the answer as untrusted data. Expiry, an unsafe route, or a stale runtime fence suppresses completion rather than widening access. Failed Ask diagnostics may expose only a validated opaque request id, an allowlisted Prisma `P####` code when present, and HTTP status; they must never expose raw exceptions, response bodies, mailbox content, questions, answers, membership ids, runtime ids, or return routes. Diagnostic values are correlation metadata only and are never caller-supplied authority.
- Except for that explicitly confined Assistant Ask child, Codex running inside the local Murph runtime or hosted execution container is assumed to have full access to that local/container filesystem. Passing repo-relative, vault-relative, or container-local paths to Codex so it can inspect or modify files is not a privacy leak by itself. Those paths still must not escape into user-facing messaging copy, public API responses, persisted logs/diagnostics, fixtures, generated docs, screenshots, provider requests, external review bundles, or other third-party outputs unless the surface has an explicit safe path policy.
- Assistant turns may execute the same canonical local assistant/vault tool catalog shape through the active vault's per-turn Murph runtime context. Message-triggered assistant auto-reply now has the same full Murph autonomy as other assistant turns, including assistant runtime control plus canonical `memory` / `automation` and canonical vault write surfaces, so any accepted inbound channel message is effectively an operator-authorized action for that bound user and vault. The hard-cut assistant command surface is Codex App Server only: it may run with normal local CLI/filesystem/env authority through Codex-specific launch/config options, while legacy OpenAI-compatible endpoint flags are not part of the command surface. That privileged Codex App Server posture still does not grant hosted-control-plane authority outside the local runtime boundary.

## Scheduled assistant action authority

An optional private follow-up attachment is a staged message effect, not general
automation-write authority. The host permits it only on eligible original turns,
binds it to actual outbox dispatch, and rejects recursive attachments. Due child
turns reuse the existing read-only scheduled configuration, with fresh committed
history and no mutation tools or hosted write ports. The source and parent IDs
are host-owned canonical fields, not model-selectable attachment arguments.

A scheduled tool action is authorized only by the trusted runtime's exact
`automationId + occurrenceAt` pair when the turn trigger is `automation-cron` and
the occurrence equals `scheduledOccurrenceAt`. Assistant Engine derives the opaque
typed occurrence scope itself; it never creates an `ain_` identifier. Model
arguments cannot choose, replay, or transform that scope. It does not grant
accepted-message targeting, participant identity, physical-mail continuation, support
escalation, subscription changes, or any other fresh-human-input capability.

Personalization transports either the existing accepted `assistantInputId` or the
additive exact scheduled pair. Web verifies the signed, member-bound runtime
callback and active hosted access in both cases; accepted-input writes retain their
mailbox and current-route causal checks, while scheduled writes never fabricate a
conversation message or participant. Scheduled authority does not bypass existing
channel or audience eligibility. An optional exact provider tool-call id is retry and
command identity only: it cannot supply, replace, or widen accepted-input or scheduled
authority. Clinical Records links remain private and use an operation-scoped retry
key. Only the exact authenticated launcher may resume through sign-in. Its one-time
claim is staged in browser history state and removed from any legacy visible fragment
without erasing unrelated state or URL context. Automatic Web-control replay is
restricted to the deterministic, non-mutating scheduled request-key branch; current
message-authorized claim creation remains single-attempt at the transport boundary.
Ordinary feedback and verified-private
support escalation both require accepted-message authority. The exact built-in
weekly usage optimizer is the sole scheduled feedback exception: an engine-bound
private member occurrence may submit one bounded feature-request audit with the
reserved `Usage optimization audit:` prefix and no changelog references. It gets
no support-email capability. A dedicated signed usage-feedback callback persists this report
without member linkage, after ordinary feedback sanitization. Producers never
fall back to the ordinary feedback path when older Web returns 404. Its instructions
permit only rounded usage/product metadata and generic workflow/tool labels,
never source text, health facts, names, dates, or runtime record identifiers.
Other scheduled turns receive neither feedback nor support capability. Private
usage diagnostics bind the member at signed transport, reject group workspaces,
and expose only bounded ledger aggregates and sanitized tool byte counters;
model arguments never choose a member or database.

## Hosted Ops crypto migration

The hosted crypto migration route requires an active, allowlisted Ops session.
Mutations also require an allowed origin and a closed, bounded batch request.
Vercel owns database and KMS access. Status exposes configured key identifiers,
algorithm names and SQL aggregates. Mutation responses carry counts and an
envelope pagination cursor. The local CLI uses the existing Ops browser profile.

A KMS-readable rewrap verifies the original signer and environment-bound wrap,
retains the root and generation, and verifies the replacement signature before
opening a transaction. The member lock precedes the domain lock. The envelope
and audit writes commit together only if the original status and signed JSON
still match.
See the [hosted Web migration commands](../apps/web/README.md#hosted-ops-post-quantum-migration).

## Hosted operator tasks

Linq `leave_group` uses the existing Ops authentication and same-origin boundary,
with one full opaque route reference as its selector. The silent departure
marker is independent of container retention and stores only a blind identity,
purpose-separated encrypted chat identity, timestamp and bounded reason. The
assistant tool additionally requires callback runtime identity and a persisted
non-self Linq group input scoped to that container. It derives the route rather
than accepting a room selector; any actual participant may ask. It refuses all
bound game history and active moves. The departure authority and key-retirement
contract live in `ARCHITECTURE.md` and
`docs/hosted-contact-privacy-rotation.md`.

Operator-task admission is restricted to the existing hosted Ops allowlist and
same-origin mutation boundary. Every task is bound to one active target runtime
and workspace plus the admitting operator, and a stable idempotency key is bound
to an exact hashed request shape. A diagnostic calls
`executeOperatorDiagnostic` once, cannot deliver to the member, and stores its
bounded result through the existing member-bound secure-box encryption and
expiry owner without disclosure metadata or a review turn. A message is restricted to an existing private direct
route; Web reauthorizes the member-bound task immediately before model work and
again at the normal notification/outbox boundary. Neither path creates
first-contact or group-delivery authority.

Feedback diagnostic admission accepts only a feedback id and bounded question
under existing Ops authentication and same-origin mutation checks. The server
selects and transactionally verifies existing member linkage; callers cannot
supply another target. Unlinked and group feedback cannot infer a private
workspace. A server-returned feedback diagnostic marker selects product-only,
de-identified output instructions. Results pass the existing deterministic
feedback sanitizer before encryption and at the feedback read surface; that
sanitizer remains defense in depth, not a semantic anonymity guarantee. The
model must omit private source wording, facts, values, and identifiers while
retaining synthetic reproduction and technical evidence. Feedback reads omit
member linkage and obey the existing result expiry.

Operator usage identity is runtime-owned and never a model-controlled funding
flag. Web validates the task against the callback-bound member and recorded
occurrence window before excluding its cost from allowance. The original
credential source and token evidence remain intact. Ordinary usage retains its
existing accounting and provider access checks.

## Weekly game chat authority

Prepared game-room authority belongs to `readGameChatAuthority` for both pairs
and groups. Complete provider handles, exactly one active Murph handle,
normalizable distinct contacts, unambiguous identities, a usable line and a
current Linq route prove the room. A bound game needs every current player in
that room; other people and player seat numbers do not change this authority.
An unbound group needs the original keyed audience and no other binding. An
unbound pair, or one bound elsewhere, stays visible only in its exact pair room.
Pair rematches include the invited opponent before their seat exists.
Deleting the room owner removes its binding. Resolve verified accounts where
they exist and check restrictions over their union with all extant player IDs,
including leavers. Unresolved bystanders are room evidence and acquire no
account rights. Invitation keys remain limited to two through ten contacts;
room evidence itself does not borrow the game roster limit.

During a reserved/adopted Linq line move, the existing game audience boundary
collapses only that container's persisted, provider-inventory-verified pair of
service numbers to the current route's sending self. Unknown handles receive
no exemption. Complete provider evidence, human audience/consent checks and
the game's binding or exact first-claim audience remain authoritative. Multiple unresolved
overlaps fail closed. An adopted/left source alias is egress-only and bound to
the calling container; it cannot authorize ingress or translate a native reply
or reaction. `ARCHITECTURE.md` owns the retained tombstone and rollback floor.

Composer association is best-effort and accepts exactly one configured-origin
invite token from a verified starter or seated sender. It binds only; ordinary
join claims the seat after matching memberId or verified contact read keys and
checking legal/profile prerequisites. A savepoint protects ordinary ingestion
from association statement failures. Diagnostics contain fixed reason codes only.
Groups have no automatic bootstrap producer and cannot silently change rooms.
Shared game projections expose names, status and authored evidence only for
remaining players, using a per-game naming cohort; unjoined invitees appear
as counts. A group Talk notice is the narrow
consented exception: its unseated author shares their own profile name and
submitted note, never a private invite label. Challenge notices use the same
remaining-player cohort and the target day's shared default task, never private
task overrides, a challenger's personal GameView, captions, excuses, private
replies or media. Private pending labels stay with the starter. Rematch
comparison decrypts canonical assignments
inside Web and emits only shared scalar changes and a generic individual-task
change flag, never unjoined assignments or labels. Publication and final rematch
egress compare the immutable mailbox terms revision under the game lock. An
unsupported revision policy or missing Web authority acknowledgement fails closed,
including a two-human group room. One receipt owns the invitation. A revision
fence does not prove consent after delivery: changed visible terms need renewed
individual agreement; private task review stays in the addressed app invitation.
Final lifecycle egress repeats the authority check and verifies the provider target. Lifecycle notices and recap links contain text only. Any group
report withholds the shared recap, including media and quotes. Recaps may read
only the authorized room-audience game lore, never private memory or contact
label words. Pair show identity references may include the contact photo saved
by one current player for the other, with only the pictured subject exposed.
This does not expose its owner, name or relationship, or grant direct media
access; replacement, removal, departure and blocks invalidate the reference.
They may also include each player's newest photo posts from the pair's other
settled games (exactly these two people, neither departed), which both already
saw: faces only, never prints. Withdrawal, reports, removal, departure and blocks
invalidate those the same way.
Group lore keys derive from the stored original audience, not the room
ID or current seats; a changed audience cannot inherit its notebook. Live lore
contains only room conversation and shared game state, never app-only captions
or photo details. Person notes retain memberIds beside names, but messages omit
IDs and recap callbacks include only eligible players. Group recap lore is
read-only in the runner because recap evidence includes app-only posts. Trusted
code records only the accepted canonical bare room chat line, once, within the
existing 64 KiB limit; that line must use room-visible evidence only. A separate
group missed-day batch may grant writable lore only for authorized room-visible
evidence, never app captions or media. Its producer and final egress must use
`readGameChatAuthority` for every included game and current eligible person;
a room identifier alone grants no authority. Group missed-day production uses
the guarded batch policy described below.

A kickoff reminder offer supplies no consent. Existing automation saves bind the
requesting member, exact game, chosen local time and timezone, and bounded duration.
Every occurrence requires an OK scheduled read, that exact game's live status
and the requester in its current players. Missing, ended, departed or unavailable
state suppresses delivery; another game or another person's request cannot substitute.

Group missed-day turns use that same original-audience lore namespace with
replacement writes, because their evidence contains only room conversation and
shared structural state. A mixed room never merges pair lore or different group
notebooks. Public names are disambiguated once across the room; private labels,
unjoined task overrides, captions and media never enter the instructions.
`readGameChatAuthority` remains the shared pair/group authority at collection,
publication, recovery and final egress, including two-person turnout.

The strict `game_group_missed_check_in` policy in the encrypted mailbox binds
the exact room/event/date, original-audience digest, bounded twenty-game batch,
terms versions, full remaining-player sets and canonical misses. Final egress reads this exact envelope outside its transaction;
caller-supplied batch facts cannot authorize sending. Publication and dispatch
lock all contributing game rows in ID order through their atomic claims, then
recheck the canonical batch, binding, rollout/restriction rules and audience.
Any new departure invalidates, including a nonaffected player; earlier historical
departures do not. Provider lookup and decryption stay outside these locks.
New conversation never suppresses a check-in; the room's own same-day words
reach the model as transcript evidence and it may stay quiet. Suppression,
quiet, settlement and uncertain sends retain the immutable room/date claim. Mixed rooms derive pair-before-game
reservation locks from bound live and recently settled pair-game rosters, in
stable order, and consult both receipt families by delivery hash even after
receipt metadata is rewritten. Bystanders do not alter those pair identities.

Deploy the compatible policy readers and runner before the Web producer. Older
runners reject the unknown policy before generation and older Web rejects the
room-based event as missing valid game authority, including two-human groups.
Keep the compatible reader/egress release as the rollback floor once new
envelopes exist; keep production group admission dark. No migration or backfill.


Group Talk takes the author member lock before the game lock and rechecks active
membership, profile, current verified addressed invitation and bound room presence.
One accepted event per author and seat is the quota, even if its content is later
redacted. Exact compound receipt identity and event type/author govern recovery;
pair game-only references remain readable. Publication and dispatch share the
same locked currentness validator and `readGameChatAuthority`. Preparation
of provider evidence, contact keys, names and sealed mailbox content happens
outside transactions. Stale notes/cases are terminally skipped; provider failures
retain their receipt for recovery. Deletion scrubs author-bound note fields before
actor anonymization and skips the exact unsent receipt; a deleted author cannot
pass final egress. Note-only authors do not own unrelated game terms or recaps.

Follow-up: pair and group Talk already copied into a room-owned mailbox or
imported runtime pending state is not erased by deleting its unseated author.
Final egress denies the stale notice, but exact-note mailbox content retirement
and runtime pending removal need a separately scoped revocation path. This work
does not claim to erase those copies or retract delivered consented history.

Game proposals are structural metadata under the canonical game lock. The
initiating signed-in player agrees by proposing. In pairs, the other identified
player may approve or decline; in live groups, each remaining seated player
answers only for themselves once per proposal and a strict majority applies it.
Only the proposer may cancel. Live app asks require authenticated remaining-player
membership and proven bound room authority; direct edits remain invited-starter
only. Chat and app share hidden-override preservation and the locked proposal
writer. Live editable projections exclude unjoined/departed task overrides;
explicit hidden-seat writes fail. The prepared remaining member/seat basis must
still match under lock. Chat tools resolve
identity from a current accepted group message and revalidate the runtime fence,
route and exact game binding inside the mutation transaction. Fresh provider
rosters guard shared reads; private contact labels, entries, excuses, photos and
invite tokens never enter the chat projection. Group-only game eligibility does
not grant personal AI access and cannot override suspension, consent withdrawal
or the game rollout gate. Existing group usage limits remain enforced.
Final proposal dispatch holds the game lock through its provider claim and uses
canonical rule state, including historical posted attempts after entry deletion.
Resolution receipts contain structural facts only. Their keyed reader validates
the original ask at generation, recovery and egress, without treating later
settlement or a replacement ask as revocation. Disambiguation uses authorized
shared task terms, never private labels, hidden overrides, captions or media.
Departure expiry never identifies the leaver. A notice grants only the existing
bound-room funding window, including void-game cancellation/expiry recovery.

The protected checkpoint assessment also accepts an optional sealed
`mailboxInspection` request in `assess` mode, with a distinct sealed request
schema rejected by older readers before any artifact scan, mutually exclusive with partial
recovery. It binds the exact current workspace version and authenticated snapshot
fingerprint plus at most twelve exact mailbox/input selectors. Only that snapshot
is restored in private temporary scratch; no artifact census or conversation
history scan occurs. Exact input, pending-index, mapping and terminal-group
metadata use existing readers. Missing input selectors remain explicitly
uninspectable. File/group budgets and the existing archive limits fail closed.
The job rechecks workspace identity and request expiry before emitting fixed
booleans, terminal-kind enums and counts; identifiers, content and raw errors stay
private. Scratch and keys are discarded on every exit. This mode does not call a
model, wake a runtime, replay work, publish a checkpoint, acknowledge mailboxes,
write billing state or send messages. Historical repair needs separate authority.

## Native Health notifications

The list, unread count and seen write use the authenticated member and game switch. Reads check the native session and vault authority around private reads. Post and comment events inherit the feed audience, including private replies and game-scoped posts. Actor identities are batch-opened, then current social visibility is checked again. Invitations require an addressed seat. The read mark advances atomically and cannot move into the future. Age changes come from the owner’s current You cache. Friends’ private Prizes ledgers are outside the notification audience.

## Native Health profiles

Profile extras require current session, health consent and profile audience. Cover uploads use game media ownership checks. Milestone picks bind to the offered set and display option through commit. Live selectors disclose only the chosen public card. Friend streaks require mutual active seats except for a deliberately published streak card, which omits partner identity. Shared progress reads the existing pair-board grants and the separate sleep-times scope. Selection writes never grant access. Settings approval authorizes export of retained profile choices and the member’s outgoing cheers.

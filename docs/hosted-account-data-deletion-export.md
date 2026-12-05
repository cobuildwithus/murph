# Hosted account data deletion and vault export

Last verified: 2026-12-03

## Purpose

Settings supports private vault export and canonical account deletion. Vault export requires a fresh one-use, session-bound WebAuthn assertion with user verification, then downloads the decrypted browser-vault replica JSON that powers dashboard pages. Deletion requires the current Murph session, same-origin admission and an exact typed confirmation phrase; it stays available without an approval passkey. Deletion cancels Stripe billing and owns external cleanup through a durable encrypted receipt. Historical Privy obligations must converge before the retirement release, as defined in `hosted-auth-migration.md`.

## User-facing entry points

- `/settings` includes a **Data & privacy** section.
- **Export vault** opens a confirmation dialog that requires a sensitive-data acknowledgement, creates a short-lived authorization challenge, signs it with an enrolled approval passkey, then loads the current browser-vault replica through `/api/settings/vault-export/session` and downloads it as JSON in the browser.
- **Delete account** explains that deletion is permanent and requires the exact phrase `DELETE MY ACCOUNT`. It uses the current authenticated Murph app session without creating or signing a passkey challenge, and remains available if secure approval is unavailable while vault export stays disabled. After suspension, an authenticated owner can reopen `/settings/data-privacy` and retry deletion with export disabled. After success the Settings page shows a short confirmation and redirects home; the hosted session is revoked server-side.

## Security model

Account deletion is intentionally deliberate but does not introduce a separate passkey identity requirement. The current authenticated Murph app session identifies the member, browser mutation-origin protection blocks cross-origin admission, and the exact typed phrase records explicit destructive intent before any vendor cancel, Prisma delete, or vendor-account cleanup runs. Settings export requires a fresh user-verified passkey assertion for the bulk download. Server-side dashboard reads use the internal Worker session route under their own member-authority checks.

Server reads use v2 ML-KEM-768. The passkey-confirmed Settings export may request v1 P-256 when native ML-KEM is unavailable. See the [export exception](../agent-docs/SECURITY.md#browser-vault-session-key-transport).

1. For vault export, `POST /api/settings/sensitive-action-challenge` derives a binding from the authenticated member, action kind, and Murph app-session id. It stores only a SHA-256 hash of the random challenge token and expires the row after 15 minutes. The endpoint temporarily admits the legacy `account.delete` kind so Settings pages loaded before the deletion change can finish during rollout, but the deletion route neither requires nor consumes that challenge.
2. The browser obtains a WebAuthn assertion for the complete server-generated action challenge with user verification required.
3. The export route verifies the assertion against the current encrypted approval aggregate, canonical RP/origin, member and session. It retains the verified snapshot for the final atomic counter/challenge commit; there is no provider-wallet lookup.
4. Settings vault export uses the same encrypted browser-vault replica plumbing as dashboard reads but runs through a self-contained `POST /api/settings/vault-export/session` route. The route verifies the user-verified passkey assertion first, then re-reads workspace state and pending device-sync state, compares the current workspace source-state hash against the replica's `sourceBundleHash`, fetches the encrypted retained replica from the hosted execution control client, and only then atomically consumes the one-time challenge. An existing retained replica remains exportable while source changes or device imports are pending; the response marks that state so the client explains that recent changes may be absent, and active processing receives a best-effort refresh signal. When the browser requests recorded activities, saved summaries remain exportable even if the workspace has no retained replica. Otherwise a missing replica returns a retryable error and preserves the challenge. Members with current legal consent who never granted health-data consent can export the latest retained replica. Both missing and withdrawn health-data consent prevent the export from waking processing.
5. The Settings client decrypts the browser-vault replica in-browser and downloads the decrypted JSON. The decrypted vault payload never passes through a separate hosted metadata-export endpoint; the obsolete public `/api/settings/data-export` route was removed.
6. `POST /api/settings/privacy/delete` keeps authenticated privacy access for members without active billing, resolves the current app-session member, enforces browser mutation-origin protection and the exact typed phrase, then suspends that member before starting provider cleanup. It requires and consumes no passkey authorization; any legacy authorization field is ignored.
7. All challenge and action routes enforce browser mutation-origin protection and bounded JSON request bodies.
8. An export signature is bound to one member, one app session, one action, and one challenge. Replays, cross-action use, and cross-session use fail closed.
9. Provider revocation and Retell call-object deletion run before local database deletion while local retry identifiers and token references are still readable. Retell cleanup fails closed on ambiguous provider or local-write outcomes.
10. Prisma deletion happens in a single hosted onboarding transaction and explicitly deletes child tables before the hosted member row. That same transaction first inserts a foreign-key-free cleanup receipt whose minimal vendor/runtime identifier payload is KMS-encrypted with receipt- and environment-bound authenticated data.
11. Account deletion revokes the current hosted app session and clears its browser cookie after the local delete succeeds.
12. The per-user Temporal runtime workflow is terminated best-effort before deletion starts, again after the Prisma transaction commits, and again after Cloudflare runner/R2 cleanup, so live runtime writers are stopped before local rows are removed and stale wake state is neutralized after cleanup.
13. The Stripe subscription is canceled before the Prisma transaction and fails closed: if the cancel call fails, deletion aborts with a retryable error so a deleted account can never keep an active subscription billing it. Stripe customer, Cloudflare runner-state/R2, and isolated runtime-log deletion run immediately after the local wipe and remain owned by the encrypted cleanup receipt until every target confirms completion.

## Production canary reset exception

The authenticated Linq production canary reset deletes the configured canary
account's content and runtime state through a dedicated account-deletion entrypoint.
That entrypoint verifies the current fixed canary identity and preserves primary
ingress traces and isolated runtime logs under their existing retention deadlines.
It settles runtime-log cleanup as a no-op in the encrypted retry receipt, so a
later vendor-cleanup retry cannot erase the diagnostics. It skips explicit ingress
trace deletion; the diagnostic-retention migration removes the mailbox cascade.

This exception is unavailable to ordinary account-deletion callers. Settings
deletion, including deletion of the canary through the ordinary service, still
explicitly erases ingress traces and retries isolated runtime-log deletion.
No member or mailbox payload remains solely to retain canary diagnostics.
Both ingress trace-creation paths lock the unsuspended member during their insert,
so the ordinary account-deletion suspension fence also prevents late trace
recreation after the mailbox cascade is removed. Roll out those writers and drain
old Web instances before applying the diagnostic-retention contract migration
from `apps/web/prisma/contract-migrations`. The existing post-promotion runner
owns its alias check and drain; it must not run in the predeploy Prisma lane.

## Export contract

The Settings **Export vault** workflow downloads the browser-vault replica schema
`murph.browser-vault-replica` with an additional `progressShares` array. Each share
contains its opaque award ID, admission timestamp, current attempt status, closed
failure code and a base64 JPEG only when ready. No storage key, source photo key,
prompt or provider response is exported. Retired/failed/generating attempts export
metadata only. The current medal photo is exported as a JPEG in its own record. Changing the profile photo does not remove a made share.

The authenticated, passkey-approved session endpoint emits newline-delimited JSON.
Settings requests recorded activities with `includeRecordedActivities: true`.
The first record contains the encrypted replica session, or `state: "no_replica"`
when the member has saved activities and the replica is absent. In that case the
download includes `browserVault: null` and the export timestamp. The remaining
records carry saved activities and Progress shares. The browser decrypts the
replica and appends these records as Blob parts.

Settings includes the member's retained summaries in `recordedActivities`, with
their activity ID, local day, saved timestamp and optional post ID. Web reads
and opens summaries in bounded batches, rechecking the session before each
batch is released. The same explicit export remains available after withdrawal,
even when health recording is disabled.

Progress selects at most 10,001 narrow share rows and refuses overflow before
consuming the approval or loading media. Processing is serial, with one image in
memory and one pooled transaction at a time. For N shares there is one collection
query, N status reads and up to N final status reads. The session owner rechecks in a
short transaction at each of those boundaries. Each ready picture and the
current medal photo require either one signed Images delivery and a bounded
JPEG download or one legacy Progress read and a secure-box open with the
original table and storage-key AAD. These reads run serially outside
transactions. Web rechecks the current photo selection after reading it and
clears each buffer after encoding or on failure. Privacy denial atomically retires rows, so a download racing denial or
account deletion fails before releasing that image. Revoked health-processing
consent still allows export of retained data without starting new processing,
matching vault export. A missing object or failed read fails the download; it is
never silently omitted. The route has a 300-second limit and no retry.

The export includes:

- Browser-safe private vault entities from the browser-vault policy families: allergy, assessment, condition, event, experiment, family, genetics, goal, journal, protocol, regimen, provider, sample, and workout format.
- Entity attributes, lookup ids, titles, tags, status, dates, links, and bounded body previews.
- Metric rows, metric selection rows, metric goal progress rows, source-health rows, weekly sample summaries, assistant summary highlights, timeline rows, and search rows.
- All-history lab-result rows for each measured analyte, including dated numeric or qualitative results, original and normalized units, comparator, flag, reference-range context, and safe lab and source labels.
- Browser-vault policy metadata, generated timestamp, data version, and source bundle hash already used by the browser-vault freshness contract.

Closed integration-ingest months retain their raw provider evidence in encrypted,
non-expiring objects under the existing member media prefix. Account deletion's
prefix sweep and upload-drain checks cover these objects without decrypting them.
A complete workspace archive must first materialize and verify every cold history
reference, or fail retryably; the v2 archive planner enforces this. This does not
expand the Settings dashboard export into a raw-workspace export.

The Settings vault export does not include:

- Raw local vault files or a full hosted workspace archive.
- OAuth access and refresh tokens.
- Token hashes.
- Hosted mailbox ciphertext or arbitrary decoded mailbox payload bodies.
- CSRF, browser assertion, internal request, and OAuth state nonce tables.
- Active invite codes.
- Hosted R2 object keys for workspace snapshots, browser-vault replicas, artifacts, runner secrets, or raw email.
- API key environment variable names, gateway tag JSON, AI base URLs, session IDs, turn IDs, and Stripe metering identifiers/errors.
- Usage-credit Checkout URLs, Stripe payment identifiers, semantic source keys,
  source usage references, or per-grant allocation history.

## Deletion workflow

`deleteHostedAccountData` performs deletion in this order:

1. Load the hosted member, then lock and suspend the owner plus every owned
   thread-container member in a short transaction. The committed suspension
   fence prevents relationship writers from expanding the deletion set before
   external cleanup targets are prepared.
2. Read the exact encrypted Stripe target rows and decrypt them in one
   batch outside the terminal transaction. Prepare the KMS-encrypted cleanup
   receipt outside that transaction, then best-effort terminate the per-user
   hosted Temporal runtime workflow with reason `account-deleted` before
   provider revocation, billing cancellation, or local row deletion starts.
3. Process one bounded Retell cleanup batch containing every durable provider call id, including terminal calls. Active calls are stopped before their provider objects are deleted. A confirmed deletion or confirmed absence clears the local provider id; any ambiguous provider or local-write failure retains the row and id for retry and aborts account deletion. Unbound active reservations are reconciled by their Murph call metadata, and the final Prisma transaction rechecks that no provider id or active reservation remains.
4. Revoke wearable/device provider access with the existing device-sync provider `revokeAccess` hook before local device rows are deleted. A provider callback locks and rechecks its owner before starting provider work. A browser-proof failure or first-delivery provider rejection/missing authorization code may discard only the exact owner/provider's unconsumed admission, returning its stored callback context atomically and never entering provider exchange. Once provider completion may have begun, its consumed OAuth-state row remains an in-flight deletion claim until revocation is confirmed or the exact credential has durable connection or failed-cleanup ownership. Every redelivery of a consumed row is an unconditional replay; mutable query fields cannot reinterpret or remove it. Admission-expiry sweeps and inactive-owner cleanup delete only unconsumed states, while the successful connection or durable failure write deletes the exact consume epoch in the same database transaction. Ordinary disconnect, consent withdrawal, and account deletion retain the exact durable cleanup credential after an ambiguous provider response or when provider configuration does not supply a revoke hook; only confirmed revocation atomically releases that generation. Credential kind `none` is the sole durable proof that external cleanup is unnecessary. Missing credential material fails closed regardless of legacy lifecycle status. The terminal transaction rejects a remaining callback claim or token-refresh lease, locks the connection and source rows with two ordered set queries, and compares the complete raw credential, connection, provider-application, refresh-lease, and source authority snapshot against the pre-revocation snapshot. Junction-routed Garmin and other Junction sources are deregistered through Junction when configured.
5. Cancel the Stripe subscription fail-closed: a cancel failure or a missing Stripe client while a subscription reference exists aborts deletion with a structured error. An already-canceled or missing subscription counts as done.
6. Cancel any Family plan Stripe subscriptions owned by the member before local Family group rows are removed. A family cancel failure also aborts deletion fail-closed.
7. Delete Kernel browser sessions, every Managed Auth connection for the
   member's profile, and the profile before deleting Prisma-hosted account
   rows. Inside the canonical deletion transaction, lock the complete runtime
   and projection-member sets with ordered set operations, re-read and compare
   the exact encrypted/lookup target fingerprint, insert the prepared
   foreign-key-free receipt, then delete dependent rows in bounded,
   foreign-key-ordered statement layers before the hosted member row. Provider,
   KMS, and root-Prisma work never runs inside this terminal transaction. If
   target revalidation, runtime-set proof, or receipt insertion fails,
   canonical account deletion does not commit. Historical usage-credit rows
   that are already terminal skip per-purchase preparation transactions; the
   terminal owner revalidates all rows and detaches payer references with one
   guarded set update, independent of account lifetime purchase count. For a
   phone-transfer source deletion, identity reconciliation and the channel
   mailbox ciphertext are prepared before this transaction without reserving
   causal or lane sequences. The locked transaction compares the exact raw
   source/target identity, routing, and email-authorization snapshot, then
   allocates both mailbox sequences and inserts the prepared row atomically
   with the other database-only mutations.
   After suspension and before cascading Health wins rows or deleting their
   owner's keys, Web retires the member's photo attachments and purges their
   sealed objects from the Progress store. Each attempt handles up to 50
   attachments per member and retains the record for any failed purge. A full
   page with more work returns a retryable response before the cascade.
   The game owner prepares shared-word transfers and viewer-private departure
   labels before this transaction. Under ordered game locks it revalidates the
   snapshot, transfers encryption ownership to the lowest-seat survivor, deletes
   account-owned entries, and retains anonymous seats and frozen ticket parties.
   Labels never transfer between viewers; games with nobody remaining are deleted.
   Private `game_reply` rows cascade from both the parent entry and the author's
   game profile. This removes replies sent or received by the deleted member,
   including encrypted inline audio, while preserving the survivor's posts and
   anonymous seat history. A reply report's reporter-owned encrypted text/audio
   snapshot survives deletion of the live reply or reported account; deletion
   of the reporter removes that evidence with their reports.
8. Best-effort terminate the per-user hosted Temporal runtime workflow again after the Prisma transaction commits.
9. Immediately attempt the receipt-owned Cloudflare Durable Object/R2, isolated runtime-log, Stripe-customer cleanup. Persist completion independently per target. Each target shares the five-second response-path budget plus a small receipt-settlement margin. Unconfigured, partial, timed-out, and failed targets remain pending.
10. Best-effort terminate the per-user hosted Temporal runtime workflow again after Cloudflare cleanup, so any sleeping workflow state that survived a concurrent wake attempt is neutralized.
11. The existing hourly retention sweep claims due receipts with a bounded lease and retries unfinished targets with capped exponential backoff, a fifteen-second target budget, and bounded four-receipt concurrency. A confirmed missing vendor object or absent Durable Object state is idempotent success. Completed targets are not retried, and the receipt is erased only after all targets converge.
12. Return schema `murph.hosted-account-data-deletion-result.v2` with deletion counts, provider revocation outcomes, vendor account deletion outcomes, Cloudflare cleanup status, `cleanupPending`, and retention notes. Settings shows a pending-cleanup state until that field is false.

## Store coverage

| Store | Delete mode | Export mode | Notes |
| --- | --- | --- | --- |
| `prisma.health_time_entry` | Member cascade for occurrences, week pins and week seals | Approved Settings export | Exports occurrences and weekly adjustments in server sequence, including zero-second receipts, their recorded valuations and versions. Derived pricing pins are omitted. Retained receipts remain exportable after health consent withdrawal. |
| `prisma.health_activity` | Member cascade | Approved Settings export | Includes saved activity summaries and their local day. |
| Health wins posts, comments, cheers, hides and win sets | Cascade from member or parent post | Outside the vault-only Settings export | Deletes the member's posts and comments, activity on their posts, their cheers, hides involving them in either direction, and their suggestion sets. A run post's sealed painting is a field of the post: deleting the post or removing its route card clears it. |
| Health win text history | Member cascade | Omitted | Deletes the member's opaque achievement digests, version, presentation watermark and evaluation metadata. |
| Health wins photo attachments and sealed Progress objects | Retire and purge before member cascade | Outside the vault-only Settings export | Attachment ownership and the sealed storage key survive a failed purge. The object lifecycle covers staged, published and retired photos. |
| Weekly game replies (`game_reply`) | Cascade from author profile or parent entry/game | Not included in the vault-only Settings export | Encrypted text or inline AAC audio, no transcript. Report evidence is reporter-owned and follows report lifetime. |
| `prisma.hosted_member` | Live delete | Metadata/counts | Deletes the member row, including companion contact timestamps and latest client platform/version/build/OS/model, after explicit child cleanup. These diagnostics are omitted from the vault-only Settings export. Prisma cascade remains a safety net. |
| `prisma.hosted_auth_record` | Member cascade | Not exported secret | Deletes member-bound login users, accounts and sessions. Independent pre-member verification/rate-limit records expire through bounded retention. No login record or bearer is exported. |
| `prisma.hosted_member_approval_credentials` | Member cascade | Not exported secret | Deletes the encrypted approval credential aggregate and saved recovery-key digest. |
| `prisma.hosted_sensitive_action_challenge` | Live delete | Not exported secret | Deletes hashed authorization challenges and durable Assistant approval decisions stored in the same member-scoped table. Raw tokens, signatures, action hashes, and approval material are never exported. |
| `prisma.hosted_member_identity` | Live delete | Confirmed data export | Deletes encrypted contact hints. Confirmed export includes user-facing phone/contact fields and omits lookup keys and active phone-code attempt IDs. |
| `prisma.hosted_group_participant_observation` | Documented retention | Not exported derived data | Global blinded roster evidence is not member-owned authority, account deletion does not remove it, and it expires no later than 14 days after its latest observation. A recreated account can match live evidence before expiry. User exports omit this derived evidence and its lookup keys. |
| `prisma.hosted_address_book_projection` | Live delete | Metadata/counts | Deletes the member's opt-in projection revision and enabled state before the member row. Export reports metadata/counts only. |
| `prisma.hosted_address_book_contact` | Live delete | Not exported secret | Deletes member-scoped phone tokens and encrypted advisory labels before the projection, preventing subsequent advisory lookup. Export never includes tokens, ciphertext, projected names, or third-party phone values. Labels already emitted into model/provider content cannot be recalled. |
| `prisma.hosted_member_routing` | Live delete | Confirmed data export | Deletes encrypted Linq, Telegram, and reply-alias routing bindings. Confirmed export includes decrypted user-facing routing IDs while omitting lookup keys. |
| `prisma.hosted_member_email_authorization` | Live delete | Confirmed data export | Deletes verified-email and direct-public-sender authorization records. Confirmed export includes addresses when available while omitting lookup keys. |
| `prisma.hosted_member_billing_ref` | Local reference delete | Confirmed data export | Deletes local encrypted Stripe references. Confirmed export includes local Stripe customer/subscription references. The Stripe subscription and customer themselves are canceled/deleted by the vendor-account deletion step. |
| `prisma.hosted_account_deletion_request` | Member cascade | Omitted | The suspension transaction records a confirmed member request and its next retry time. External retention claims one due request per run and retries the deletion service independently of the browser session. |
| `prisma.hosted_account_deletion_cleanup` | Receipt delete after external convergence | Not exported secret | Foreign-key-free retry owner created atomically before canonical member deletion. Stores only a KMS-encrypted minimal identifier payload, per-target completion, bounded lease, and retry metadata; the hourly retention sweep deletes it after isolated runtime-log, Cloudflare and Stripe-customer cleanup all converge. |
| `prisma.hosted_account_group` | Live delete | Metadata/counts | Deletes Family plan groups owned by the member. Export reports counts only and never exposes other members' private account data. |
| `prisma.hosted_account_group_membership` | Live delete | Metadata/counts | Deletes the member's Family memberships and memberships in groups they own. Export reports counts only. |
| `prisma.hosted_account_group_invite` | Live delete | Metadata/counts | Deletes Family invitations sent, accepted, or owned through the member's Family group. Export omits invite codes and private target contact values. |
| `prisma.hosted_account_group_billing_ref` | Local reference delete | Metadata/counts | Deletes local Family Stripe references for groups owned by the member after fail-closed Family subscription cancellation. |
| `prisma.hosted_group_current_sender_clarification` | Live delete | Metadata/counts | Deletes short-lived exact-message pointers for pending answer-audience clarifications when either the group runtime or requesting member is deleted. The question text is not copied into this table. |
| `prisma.hosted_mailbox_item` | Live delete | Metadata/counts | Deletes mailbox envelopes, inline ciphertext refs, dedupe keys, and sequence data. Export includes envelope metadata and payload presence/byte counts while omitting dedupe keys and payload refs. |
| `prisma.hosted_mailbox_payload` | Live delete | Not exported secret | Deletes encrypted mailbox payload ciphertext. Export reports payload presence and bytes while omitting ciphertext and arbitrary decoded payload JSON. |
| `prisma.hosted_mailbox_lane_counter` | Live delete | Metadata/counts | Deletes per-lane counters so deleted users cannot resume old lanes. |
| `prisma.hosted_workspace` | Live delete | Metadata/counts | Deletes workspace checkpoint refs, browser vault replica refs, wake state, and redacted status. |
| `prisma.hosted_phone_call` | Provider delete, then live delete | Metadata/counts | Stops active Retell calls and deletes every known Retell provider object before clearing the local provider id and deleting phone-call rows plus encrypted private briefs/results. The row and provider id remain retry ownership on ambiguous cleanup. Export reports counts only and omits private content and ciphertext. |
| `postgres.hosted_runtime_log` | Receipt-owned retry delete | Documented only | Deletes isolated redacted runtime diagnostics under the same advisory lock used by append. The cleanup receipt retries failures after canonical member deletion; append rechecks primary suspension or existence after acquiring the lock, so late drains cannot recreate rows. |
| `prisma.hosted_user_crypto_envelope` | Live delete | Metadata/counts | Deletes signed domain root envelopes. Export reports counts only. |
| `prisma.hosted_user_crypto_audit` | Live delete | Metadata/counts | Deletes hosted crypto provisioning audit rows. Export reports counts only. |
| `prisma.hosted_ai_usage` | Live delete | Metadata/counts | Deletes local AI usage rows. Already-submitted vendor metering may remain externally. |
| `prisma.hosted_ai_usage_period` | Live delete | Metadata/counts | Deletes local allowance-period snapshots. Export includes period windows, allowance totals, and billing-state metadata while omitting internal reconciliation identifiers. |
| `prisma.hosted_usage_credit_entry` | Live delete | Not included in vault export | Deletes append-only usage-credit ledger rows before purchase and member rows. The deletion result reports row counts; browser-vault export omits semantic source keys, source usage references, and per-grant allocation history. |
| `prisma.hosted_usage_credit_purchase` | Live delete | Not included in vault export | Deletes local purchase state and encrypted Stripe references after its ledger entries. The deletion result reports row counts; browser-vault export omits Checkout URLs and payment identifiers. Stripe retains legally required payment records under its own processes. |
| `prisma.hosted_product_feedback` | Live delete | Confirmed data export | Deletes and exports only explicitly member-linked product feedback rows. Ordinary assistant-captured feedback is de-identified and stored without a member relation, so it cannot be associated with an account export or deletion request. |
| `prisma.hosted_linq_daily_state` | Live delete | Metadata/counts | Deletes Linq daily inbound/outbound quota counters. |
| `prisma.hosted_linq_invite_delivery` | Live delete | Metadata/counts | Deletes signup-link delivery records whose delivery identity contains the member id; unrelated operational delivery records remain under their normal retention policy. Historical orphan cleanup is finalized after production promotion and the prior-function drain. |
| `prisma.hosted_invite` | Live delete | Metadata/counts | Deletes invite codes and channel metadata owned by the member. |
| `prisma.hosted_consent_event` | Live delete | Confirmed data export | Deletes member-scoped consent event history. Confirmed export includes event scope/source/action and document metadata. |
| `prisma.hosted_consent_grant` | Live delete | Confirmed data export | Deletes member-scoped consent grant state. Confirmed export includes grant scope/source/status and document metadata. |
| `prisma.device_connection` | Live delete | Metadata/counts | Requires confirmed provider revocation before deleting durable cleanup credentials. Ambiguous revoke or missing provider cleanup keeps the exact credential-bearing row inert and retryable; only credential kind `none` records confirmed local release or an explicit no-cleanup contract. The terminal transaction revalidates the exact stored credential/connection epoch before erasure. |
| `prisma.device_sync_companion_capture_receipt` | Live delete | Metadata/counts | Deletes bounded operational replay receipts, identified by connection and source night with an envelope hash, before connection rows. Receipts expire after 30 days and are capped at 64 per connection. |
| `prisma.device_token_audit` | Live delete | Metadata/counts | Deletes token audit history. |
| `prisma.device_sync_signal` | Live delete | Metadata/counts | Deletes pre-existing wake/sync signals. Deletion-time provider revocation does not enqueue new disconnect or wake work. |
| `prisma.device_connect_intent` | Live delete | Metadata/counts | Deletes short-lived hosted device connect intents. Export reports safe metadata only and omits assertion/nonces and routing internals. |
| `prisma.device_oauth_session` | Live delete | Metadata/counts | Deletes pending provider OAuth state. Admission-expiry, invalid-browser-proof, definitive first-delivery no-provider callbacks, and inactive-owner cleanup apply only to exact unconsumed rows. Every consumed callback state is retained across expiry, replay, suspension, and ambiguous provider outcomes until the exact epoch transfers atomically into a successful connection, durable cleanup owner, or confirmed no-authority terminal outcome. Terminal erasure fails closed while such a claim remains. |
| `prisma.device_agent_session` | Live delete | Metadata/counts | Deletes local agent bearer-token hashes and agent session metadata. |
| `prisma.companion_push_route` | Live delete | Not exported secret | Deletes the Apple push token, installation id, environment, and alert preference used for companion app and game notifications. Browser-vault export omits the route and token. |
| `prisma.apple_health_reopen_push` | Live delete | Metadata/counts | Deletes the record of each "Open Murph" push sent after the phone stopped delivering Apple Health data: when data last arrived, the schedule step, the outcome, and when it was sent. Rows hold no health values or message content. |
| `prisma.device_browser_assertion_nonce` | Live delete | Metadata/counts | Deletes outstanding browser assertion nonces. |
| `prisma.clinical_record_connect_intent` | Live delete | Metadata/counts | Deletes short-lived member-bound Clinical Records claims; raw claims are never stored or exported. |
| `prisma.clinical_record_oauth_session` | Live delete | Not exported secret | Deletes SMART state rows and encrypted PKCE verifiers; state, verifier, endpoint, and scope details are omitted from export. |
| `prisma.clinical_record_connection` | Live delete | Metadata/counts | Deletes encrypted patient context and access/refresh tokens. Canonical imported records remain governed by the vault export/deletion path. |
| `prisma.clinical_record_retrieval_run` | Live delete | Metadata/counts | Deletes generation/status/count metadata; raw FHIR bodies are never stored in this table. |
| `prisma.clinical_record_retrieval_request` | Live delete | Not exported secret | Deletes run-scoped request idempotency fingerprints and byte accounting before runs and connections; provider page URLs are not persisted here. |
| `prisma.hosted_web_internal_request_nonce` | Live delete | Metadata/counts | Deletes per-user anti-replay nonces; bounded hourly global expiry is additive and does not replace this delete. |
| `prisma.device_webhook_trace` | Live delete | Documented only | Deletes webhook traces for provider accounts linked to the member's device connections when linkage is available. User export omits trace rows and trace counts until the minimized webhook trace model has a safe user linkage. |
| `kernel.managed_auth_connections` | Live delete | Not exported secret | Deletes durable domain connections, saved credentials, and active login workflows before the member profile. Murph does not persist connection ids or credential values locally. |
| `cloudflare.runner_durable_object` | Best-effort delete | Documented only | Hosted execution control clears user runner SQL state and alarms when configured. |
| `cloudflare.r2_user_artifacts` | Best-effort delete | Documented only | Hosted execution control deletes opaque user bundle, artifact, browser vault replica, runner-secret, and raw-email objects when web-hosted domain root context is available. Root envelopes are canonical in web Postgres. |
| `temporal.per_user_runtime_workflow` | Best-effort delete | Documented only | Account deletion terminates the per-user hosted Temporal runtime workflow before local deletion starts, after the Prisma deletion commits, and after Cloudflare cleanup, stopping live writers before row deletion and neutralizing sleeping wake flags and runtime-result wake state. |
| `providers.oura_whoop_strava` | Best-effort delete | Metadata/counts | Existing provider revocation hooks run before local token deletion. Provider-side retention remains provider-controlled. |
| `providers.linq_telegram_email_messages` | Local reference delete | Metadata/counts | Deletes Murph-hosted mailbox and routing records; external carrier, Telegram, Linq, and email-provider copies are outside this endpoint. |
| `providers.stripe` | Best-effort delete | Documented only | Cancels the Stripe subscription before local deletion (fail-closed), then deletes the Stripe customer through receipt-owned retry after the local wipe. Outcomes are reported in the deletion result. |
| `backups` | Documented retention | Documented only | Live data is deleted immediately. Backup copies age out under infrastructure retention and must not be restored except under documented recovery controls. |

## Cloudflare runner and R2 cleanup

The Cloudflare hosted-control package now exposes `POST /internal/users/:userId/account-data/delete`. The worker route requires the same Vercel OIDC authorization and bound-user header checks as the existing hosted runner control routes and enforces a 4 KiB JSON body limit.

The Durable Object deletion method:

- clears cached runner crypto state for the target user;
- preflights the Durable Object bound user before deleting R2 objects;
- reads web-hosted runtime and ingress root context so opaque per-user prefixes can be derived;
- attempts deletion for user-scoped bundle, artifact, browser vault replica, runner-secret, and raw-email R2 keys when the R2 binding supports deletion/listing;
- leaves hosted domain root envelopes in web-owned Postgres for the web deletion transaction;
- deletes runner SQL state for that user only and rejects deletion if the Durable Object is bound to a different user;
- clears the Durable Object alarm and then calls Durable Object storage `deleteAll()` so non-SQL keys cannot survive; already-absent state is retry-safe, and the response must explicitly confirm `deleteAllCompleted`;
- best-effort destroys the warm runner container for the deleted user so live container state does not linger until normal container expiry.

Container workspace artifacts are covered to the extent they are persisted through the existing R2/runner-state contract. Ephemeral live container filesystem state is not separately addressable by this MVP because the existing worker/container contract does not expose a per-user container filesystem wipe primitive.

A legacy Worker response without `deleteAllCompleted` is intentionally
nonterminal even when its older alarm and SQL-state booleans are true. Deploy
the capability-bearing Worker before the receipt-producing web build and keep
it as the Cloudflare rollback floor. Apply the receipt-table migration before
deploying web.

## Temporal workflow cleanup

Hosted deletion treats the per-user Temporal runtime workflow as orchestration state, not product truth. The deletion service best-effort terminates the workflow with reason `account-deleted` before provider revocation, billing cancellation, or local row deletion starts; repeats the same bounded termination after Prisma account rows are deleted successfully; and repeats it again after Cloudflare cleanup. A missing or already-finished workflow is considered cleaned up, and timeout or transport failures are logged as sanitized best-effort cleanup errors without blocking deletion or Cloudflare cleanup.

The hosted runtime reconciliation-facts endpoint also fails closed for stale workflow wakeups: if the member is missing, suspended, or not active, facts return `blocked` with reason `user_not_active` and no retry. If an active member has durable work pending but no hosted workspace row, facts return `blocked` with reason `hosted_runtime_not_configured` and no retry. Those guards prevent a sleeping workflow from turning stale mailbox, manual, or workspace wake state into a new Cloudflare execution after deletion or deactivation.

## External providers, vendors, and backups

Deletion cannot guarantee immediate erasure in systems Murph does not control. The deletion/export result therefore always carries retention notes for:

- Linq, Telegram, carrier, and email-provider copies of messages or routing events already delivered to those external systems;
- App Server provider threads, Murph session/workspace artifacts, provider
  messages, recipient devices, and backups that already contain an emitted
  address-book advisory label; deleting the live projection prevents future
  lookups but cannot recall that generated content;
- infrastructure backups and restore media that age out under documented retention.

Stripe vendor accounts are actively deleted by the deletion workflow itself: the subscription is canceled fail-closed before the local wipe, and the encrypted deletion receipt retains retry ownership for the customer afterward. Local usage-credit purchase rows and their encrypted Stripe references are deleted with the account. Stripe retains records it is legally required to keep (for example invoices and payment records) under its own documented processes after the customer object is deleted.

The owner and owned thread-container members are locked and suspended before
the external-target snapshot is prepared. Runtime and direct/Family Stripe
relationship writers serialize on that lifecycle fence and reject a
suspended owner; the destructive transaction re-reads the complete target set
under the canonical group/Family/member lock order and aborts if it changed.
The retirement gate resolves historical provider receipts before removing their
lookup columns; new receipts retain independent target progress and retry ownership.
Provider work shares one abortable attempt deadline, with Cloudflare bearer
acquisition and request execution inside that deadline and runtime deletions
limited to a fixed worker pool.

Retell call objects are actively deleted before the local wipe. The local phone-call row remains available for retry until Retell confirms deletion or confirms that the object is already absent; account deletion does not report success while a Retell provider id remains.

## Tests

`apps/web/test/hosted-account-data-service.test.ts` covers:

- the exact destructive phrase requirement;
- rejection of lowercase, whitespace-mutated, or missing confirmation payloads;
- uniqueness and completeness of the store-coverage matrix for every high-value store listed above;
- non-empty notes plus valid deletion/export modes for each store.
- deletion ordering that stops the Temporal runtime before local deletion, atomically persists cleanup ownership before member removal, keeps external cleanup after Prisma commit, and skips external cleanup when the transaction fails.
- Temporal workflow termination ordering before deletion, after Prisma commit, and after Cloudflare cleanup, plus hosted reconciliation-facts blocking for deleted, inactive, or unconfigured users.
- durable external cleanup: receipt-bound KMS encryption, atomic receipt ownership, independent target progress, idempotent retry, lifecycle-fenced target snapshots, unconfigured-target and legacy-Worker pending state, abortable provider-attempt deadlines, lease-loss handling, fixed Cloudflare worker concurrency, and bounded batch isolation.
- Family account cleanup: owned Family subscriptions cancel fail-closed, Family memberships/invites/billing refs are deleted with account rows, and Family Stripe customer references are deduped with direct billing customer cleanup.
- Retell cleanup: terminal and active provider objects are deleted, active calls stop first, confirmed absence is retry-safe, ambiguous failures retain local provider ids, bounded extra batches require retry, and the final transaction rejects any remaining provider id or active reservation.
- usage-credit cleanup: store coverage includes purchase and ledger rows, deletion counts both stores, and ledger entries are deleted before purchases and hosted member rows.

Any future account data store should update `HOSTED_ACCOUNT_DATA_STORE_COVERAGE`, the deletion/export implementation, this document, and the coverage test in the same change.

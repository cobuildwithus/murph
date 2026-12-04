# Testing And CI Map

## Current Repo Checks

| Change or evidence | Command |
| --- | --- |
| Repo scripts and verification configuration | `pnpm test:repo-tools` |
| Agent doc structure, budgets, plan age and production URLs | `pnpm docs:hygiene` |
| Documentation inventory and ownership | `pnpm docs:gardening`, `pnpm docs:drift` |
| Workspace types and package boundaries | `pnpm typecheck` |
| Diff-selected local proof | `pnpm test:diff` |
| Deterministic package and app behavior | `pnpm test` |
| Package or app lane only | `pnpm test:packages`, `pnpm test:apps` |
| CLI command and fixture integrity | `pnpm verify:cli`, `pnpm test:scenario-integrity` |
| Public Web routes and viewport behavior | `pnpm --dir apps/web test:viewport-overflow` |
| One synthetic assistant journey | `pnpm test:assistant:live -- --test "<name-pattern>"` |
| Full acceptance | `pnpm verify:acceptance` |

Use the [verification guide](../operations/verification-and-runtime.md) for
delivery gates, executor selection and prerequisites. The
[root scripts](../../package.json) define local commands and the
[release plan](../../scripts/release-verification-plan.mjs) assigns CI shards.

On a pull request, Host Support runs only the shards its diff can reach
(`scripts/ci-diff-reach.mjs`, tested by `scripts/ci-diff-reach.test.mjs`). It
diffs the exact merge commit against its base parent, maps each file to its
workspace package, and adds every package that depends on one (declared
dependencies, plus Cloudflare's bundle-only CLI closure, since the runner
bundle ships the CLI). Either app brings both apps, since each reads the
other's files.
Any file outside a workspace package (root config, lockfile, scripts, docs,
workflows) or an unreadable diff runs everything, and so does every main push.
Package coverage keeps a matrix shard whole when any of its packages is
reached. The Web, PostgreSQL, Cloudflare, and runner-bundle jobs skip when
nothing reaches them; the browser smoke and CLI host matrix decide inside their
steps, since a required check must report a result. When a package's code is
not reached but files its tests read are (a workspace path outside a comment,
in the test or a local helper it imports), the build/typecheck job still runs
those test files. An app whose tests read a package's files depends on it.
`Release checks (ubuntu)` accepts a skipped shard only on a pull request whose
plan succeeded and marked that shard unreached.

### Focused verification

The live runner defaults to the pinned npm Codex binary. Select a locally built
native binary with `--codex-command <absolute-path>`; the same executable handles
subscription login preflight and the selected journey. No custom isolation
flag is required. Provider mode uses an isolated temporary home; subscription
mode retains ambient personal configuration and is developer-local evidence. Ambient
`MURPH_REAL_CODEX_COMMAND` does not override this explicit command-line choice.

A rejected live selector prints up to 20 exact matching names, an omitted count,
and a read-only discovery command. Use a distinctive part of a rendered name
as the `--test` regular-expression pattern, preserving parameterized values
and escaping regex metacharacters when needed. Enumeration finishes before
the runner checks login or starts a journey:

```sh
MURPH_RUN_REAL_CODEX_E2E=1 pnpm --dir packages/assistant-engine exec vitest list --config vitest.config.ts test/assistant-codex-real-e2e.test.ts --tagsFilter real-codex-live --json
```

`node scripts/run-postgres-tests.mjs --shard 1/3 --workers 4` runs the first
of three required PostgreSQL shards. Host Support prepares an isolated PostgreSQL 17
service with the checked-in Prisma migrations, then discovers Web tests that
declare a `MURPH_TEST_*POSTGRES*` flag and all `*.db.test.ts` files. The runner
uses the broad Web Vitest config, enables the concurrency, runtime-log, and
iMessage enrollment database owners, and splits each shard across four
workers. Each worker gets its own copy of the migrated database (`CREATE
DATABASE ... TEMPLATE`) and runs its files serially in it, so no two files
share a database at once. Files are dealt longest first to the least-loaded of
the 3 x 4 workers by the seconds in `scripts/postgres-test-times.json`; a file
with no record weighs the median. Every run prints fresh times as
`[postgres-file-times] {...}`. To refresh the file, save the three shard logs
and run `sed -n 's/.*\[postgres-file-times\] //p' shard-*.log | jq -s 'add | to_entries | sort_by(.key) | from_entries' > scripts/postgres-test-times.json`.
Its in-memory receipt requires every selected file exactly once, at least one
executed case per file, and no skipped, pending, or failed cases. Missing files,
collection errors, interrupted runs, and an empty inventory fail the existing
required `Release checks (ubuntu)` aggregator. Consent and supplement search
retain their separate required database lanes below.

For local proof, use an isolated loopback `murph_test_<slug>` database, run
`pnpm --dir apps/web prisma:generate` and
`pnpm --dir apps/web prisma:migrate:deploy` with that `DATABASE_URL`, then invoke
the same runner. `--shard 1/1` selects the full discovered inventory; other shard
counts partition it without accepting file filters that could silently narrow
the required proof. Provider boundaries remain synthetic in these existing
suites; the gate proves production database owners, not live provider behavior.

The encrypted-only phone-call predeploy guard is covered by
`phone-calls-encrypted-private-content-guard-postgres.test.ts`. With a dedicated
loopback `DATABASE_URL` and `MURPH_TEST_POSTGRES_CONCURRENCY=1`, run it through
the hosted Web test wrapper. Temporary synthetic tables exercise the real
migration against SQL NULL, JSON null, retained JSON objects/scalars/arrays,
and missing/empty brief ciphertext. The suite also checks current encrypted-only
writes, rejected later plaintext writes, retained encrypted content, and the
continued presence of the physical JSON columns.

`phone-calls-private-content.test.ts` covers bound encrypted briefs/results,
absent results, and invalid ciphertext; `phone-calls-status.test.ts` covers
bounded result decryption and ordering. Result/provider and service suites
retain first-writer, request-key replay, consult, and notification recovery
proof. `phone-calls-result-notification-store.test.ts` retains the member-first
lock and call-row existence check for late result and stop callbacks.
`hosted-phone-call-private-storage-classification.test.ts` classifies the
encrypted-only Prisma model and preserves historical additive-migration proof.
The cross-app `hosted-local-retell-call-result-roundtrip-e2e.test.ts` uses the
shared Web testkit's bound brief encryption and covers durable encrypted results,
webhook replay, and notification recovery. Local unit/PostgreSQL proof does not
establish production deletion, deployment, or prior-function/Workflow drain;
those staged gates are owned by `apps/web/README.md`.

### Domain-specific verification

| Command | Purpose | Current coverage |
| --- | --- | --- |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm --dir apps/web test -- hosted-mailbox-engagement-postgres.test.ts` | Opt-in local PostgreSQL proof using transaction-local temporary tables and the production mailbox engagement lookup. | Accepted Telegram/email conversations and meal captures qualify within 28 days; consumed/content-retired conversation metadata remains eligible. Old rows, unrelated members, unknown event families, and system-only work do not qualify. Pair with `hosted-orchestration-reconciliation-facts.test.ts` for inactivity and usage authorization. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm --dir apps/web test:prepared test/hosted-onboarding-linq-terminal-retry-postgres.test.ts` | Opt-in real-PostgreSQL proof for one terminal Linq send retry; requires an isolated loopback test database with the current schema. | Concurrent claims, provider ambiguity, direct/group and multipart recovery, both acceptance/receipt arrival orders, replacement receipt projection, and current route/access/line/chat blocks. Exported first-turn completion covers concurrent delivered/failed receipts, no-receipt acceptance, readable durable mailbox handoff, and replay without another provider send. Companion terminal-retry, HTTP, and delivery-route tests prove exact failure matching, preserved payloads, disabled SDK retries, and post-response scheduling. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm --dir apps/web test:prepared test/hosted-linq-instant-first-turn-disposition-postgres.test.ts` | Opt-in local PostgreSQL first-turn ownership proof. | Dispositions (including held egress), losing abandonment, atomic first rejection, rejected retry reconciliation, five-minute reservation and sealed replay (with the same provider key), stale-owner dispatch fencing, later-event and egress empty-reservation skips, missed-CAS blocking, transaction rollback, one-read/no-write clean chats, late results, same-millisecond versions and legacy held rows. Real encrypted mailbox rows prove the held-only later-member witness excludes same-message edits, echoes, other chats, older messages and an absent held item. Companion `hosted-onboarding-linq-egress-engagement.test.ts` exercises the real route: held commit probes pass with a later message even with answered IDs; real sends and intent/idempotency checks aimed at the held input with a later member message end as terminal superseded. Lone held inputs, reaction/progress purposes, sealed and fresh reserved rows retain retryable vetoes; later-event checks preserve sealed and held rows byte for byte. Absent and sealed rows retain base scan costs; edits resolve their own source reference. Answered and fallback behavior stays unchanged. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm --dir apps/web test:prepared test/hosted-telegram-incoming-reply-postgres.test.ts` | Opt-in local PostgreSQL incoming Telegram reply proof without member binding. | Duplicate and overlapping updates, lost responses, 429 retry timing, permanent rejection, distinct updates and unchanged group targets. |
| `pnpm --dir packages/assistant-engine test test/hosted-reserved-web-schema.test.ts` | Runs the pinned Codex App Server against a loopback Responses server for Sol in both hosted catalogs and Astra in its enabled catalog. Compares the complete native `web.run` parameter schema and function envelope with the provider-accepted fixture from #5185. Before changing the fixture, verify the proposed catalog on both live models using the hosted web admission journey and a native web lookup. | The unconditional release build/typecheck step feeds the required `Release checks (ubuntu)` check. |
| `.github/workflows/foreground-reply-state-cardinality.yml` | Every-PR asymptotic gate that requires foreground reply filesystem work to saturate as unrelated persisted state grows. | The shared meter, convention-discovered `*-state-cardinality.test.ts` probes, fail-closed primitive coverage, and maintenance rules are specified in `agent-docs/references/README.md#foreground-reply-state-cardinality`. |
| `pnpm exec vitest run --config packages/cli/vitest.workspace.ts --no-coverage packages/cli/test/review-gpt-package-concurrency.test.ts` | Hermetic ReviewGPT packaging format guards. | PR-bound default, `--both`, and `--txt` modes fail before invoking packaging tools or producing and reporting incomplete artifacts; private invocation directories remain empty after each rejection. |
| `pnpm --dir apps/cloudflare typecheck` plus `apps/cloudflare/test/web-control-route-contract.test.ts` in the required Cloudflare Node suite | Compile-time and runtime drift gate for shared runtime callbacks into the hosted Web control plane. | The transport accepts only branded descriptors from the policy-owning route registry, so raw or unregistered method/path callers fail typecheck. The test enumerates every static descriptor, proves the exact method/path maps to its declared operation, and proves the opposite method and path variants stay blocked; it also covers bounded query binding, the dynamic device-connect route family, and the operator-task callback. |
| `MURPH_RUN_REAL_LINQ_FIRST_TURN_EVAL=1 OPENAI_API_KEY=<key> pnpm --dir apps/web test:prepared -- test/hosted-onboarding-linq-instant-first-turn-real-model.test.ts` | Opt-in real-model semantic matrix for the Web-owned first iMessage reply. It invokes the production tool-free prompt and schema but never calls Linq or requires a destination. | Seven synthetic plain-text cases prove welcome selection for greetings and capability openers, answer selection for concrete health questions, honest handling of unavailable personal data and actions, urgent-safety posture, bounded output, and exclusion of URLs and internal persona/architecture terms. |
| `MURPH_RUN_REAL_LINQ_FIRST_TURN_E2E=1 pnpm hosted-local e2e linq-first-contact` | Opt-in real-model hosted-local E2E for the Web-owned first iMessage reply. It runs the real Web, Worker/container, Temporal, Postgres, mailbox, and runtime continuation stack while keeping Linq on the existing local HTTP stub, so no destination is required. | A real OpenAI greeting becomes the canonical Murph welcome through Web delivery ownership, the exact inbound is consumed, the runtime performs no duplicate first turn, and the next inbound reaches one runtime model request containing the complete Web-authored first exchange. |
| `node --test scripts/linq-production-canary-ci.test.mjs` and `.github/workflows/linq-production-canary.yml` | Focused source proof plus the protected scheduled production iMessage journey. | Nine weekly UTC automatic admissions with manual recovery, protected-main ancestry, current-alias and exact-deployment verification, fixed non-canceling concurrency, least-privilege checkout, live-step-only canary credentials, a fixed-target input-free reset, the ordinary member runtime model default, listener-before-send behavior, exact canonical welcome and complete bundled identity-question wording with case and separator tolerance, a synthetic identity answer that reaches the container on turn three, a natural walking-plan proposal and acceptance, zero Goals before acceptance and one active canonical Goal afterward without prescribing its title; exact save/fresh-service readback remains in `packages/cli/test/health-goal-save.test.ts`, and content-free per-turn timings even on budget failure. The reply budget is forty seconds for goal-proposal and acceptance and twenty seconds for every other turn, with the same strict per-turn limit for send-to-reply latency and inter-reply gaps; a ninety-second observation window exposes slow replies, while unavailable replies identify their turn and stage. The production GitHub Environment owns the Photon project credentials, Murph target, existing Vercel verifier values, and production base URL. Vercel owns the fixed Photon sender under `HOSTED_ONBOARDING_LINQ_PRODUCTION_CANARY_PHONE_NUMBER`. The trusted job requests fresh GitHub OIDC tokens for reset and status; shared Web claim verification and reset-only nonce consumption have fake-backed proof in `hosted-onboarding-linq-production-canary-reset.test.ts`, `github-actions-oidc-token.test.ts`, and `run-production-conversation-canary.test.ts`. The Web reset secret is temporary compatibility only; the live-provider canary owner documents its removal. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-ops-growth-canary-postgres.test.ts` | Opt-in real-PostgreSQL proof for production-canary outbound Growth attribution. | Two serialized reset/run cycles preserve six successful canary deliveries on the stable canary chat: each first turn has no sender-line key and each runtime continuation uses the distinct Murph line key. A same-line ordinary delivery on another chat remains counted while the daily snapshot excludes both canary cycles through the current canary member's canonical routing attribution. |
| `pnpm complexity:diff` | Changed-source cyclomatic debt and maximum ratchets, using the existing Babel analysis and Git merge base. Exact function moves consume removed/added AST matches once after reserving same-file occurrences; moved functions remain visible as hotspots while only unmoved functions contribute to regression deltas. Copies, changed syntax, and unrelated deletions grant no cross-file allowance. | `scripts/check-cyclomatic-complexity.test.ts` exercises committed and working-tree Git inputs, nested frames, duplicate donors, source metadata, and donor/recipient maximum protection. |
| `pnpm provider-requests:guard` | Babel-based ownership guard, included in root typecheck and diff preflight. | Scans authored production JavaScript and TypeScript for direct raw transports at registered providers. Official-SDK providers may use raw HTTP only in exact path-and-function owners registered as SDK fetch hooks/overrides, presigned byte transfers, the runtime-validated xAI `x_search` owner, the exact Gemini video-analysis owner required to preserve Murph's request-scoped provider fetch while setting explicit video FPS, or visible pre-existing migration debt. Each owner permits one call; SDK owners must retain the expected runtime import. Focused tests cover transport forms, scope-aware aliases, provider evidence, same-origin calls, exact-owner isolation, call limits, the Gemini owner mutation, and registry uniqueness. Runtime validators—not this guard—own request and response shape. |
| Focused Assistant Engine video-tool/planning tests plus Assistant Runtime mailbox video tests | Authenticated group-video authority and attachment-readiness proof. | Direct analysis remains available; authenticated Linq/Telegram group planning exposes the real tool; any participant may request another participant's exact video in the same group conversation; unverified external groups fail before materialization or provider egress. Eligible group video waits for frozen attachment evidence before notifying the active turn, while a group wake without route authority remains ineligible. The opt-in real-Codex journey uses production group instructions, prompt rendering, and tool schema to require one cross-participant call and a truthful result without invented frame inspection. |
| `pnpm exec vitest run packages/inboxd/test/inbox-media-retention.test.ts packages/assistant-runtime/test/hosted-invocation-bridge.test.ts packages/assistant-runtime/test/hosted-runtime-idle-maintenance.test.ts packages/assistant-engine/test/assistant-codex-analyze-video-tool.test.ts` plus `pnpm --dir packages/assistant-runtime exec vitest run --config vitest.config.ts --isolate=true --no-coverage test/hosted-runtime-artifacts.test.ts`, `pnpm --dir packages/core exec vitest run --config vitest.config.ts test/operations-thresholds.test.ts --no-coverage`, and `pnpm exec vitest run --config apps/cloudflare/vitest.node.workspace.ts apps/cloudflare/test/index.test.ts --no-coverage` | Hosted media follow-up proof. | Video uses a 72-hour media-byte window while image/audio keep the 14-day window; image/video bytes survive v2 snapshot planning and hosted canonical receipt replay through hosted media references, selected materialization fetches only requested media, unchanged media is not reuploaded, Worker media objects stay owner-scoped, and saved raw references retain their owning lifecycle. Historical analysis matches the conversation before freezing evidence, permits another authenticated group participant, and rejects cross-conversation or retired references. The focused live journey proves a later question uses the earlier clip without resending. |
| `pnpm hosted-billing:ci-guard` | Source-level drift guard for the hosted Stripe billing workflow. It forbids `pull_request_target`, requires the hermetic Starter-checkout/migration/config/support proof for every admitted PR, keeps writable authority out of pre-live jobs, requires serial non-canceling cleanup, and allows only the redacted matrix diagnostic artifact. Repo Hygiene runs this guard during full verification, and focused mutation tests live under `scripts/check-hosted-stripe-billing-ci.test.ts`. | `.github/workflows/hosted-stripe-billing.yml`, `.github/workflows/repo-hygiene.yml`, `packages/hosted-local-harness/src/e2e.ts`, the five-case browser matrix, and the root command contract |
| `node --test scripts/native-ios-hosted-e2e.test.mjs` | Focused behavior proof for the native iOS production canary and shared controller support. | Twelve-hour staggered schedule, current-main-only manual recovery, actual execution on every admission including unchanged revisions, committed immutable source policy, fixed non-canceling concurrency, absence of PR/deployment admission and destructive credentials, protected-main ancestry, actual production selection for both native controllers despite main advancement, exact deployment verification before native dispatch, exact deployed Web SHA dispatch, contract v3, immutable private-iOS tag/run binding, and bounded child-command ownership. Repo Hygiene runs this test. | `.github/native-hosted-e2e-controller.json`, `.github/workflows/native-ios-hosted-e2e.yml`, and `scripts/native-ios-hosted-e2e*.mjs` |
| `node --test scripts/pull-request-ci-policy.test.mjs` | Executes the actual release and Stripe aggregate gates with successful, failed, skipped, cancelled, and missing results. Checks public PR credential boundaries. | `.github/workflows/host-support.yml`, `.github/workflows/hosted-stripe-billing.yml`, and the public candidate workflows |
| `node --test scripts/github-app-token.test.mjs` | GitHub OIDC → STS → KMS JWT signing and scoped installation token lifecycle. | Ephemeral RSA signature verification, integrity rejection, explicit repository/permission scope, credential refresh, and action post-job revocation. Repo Hygiene runs this test. | `scripts/github-app-token*.mjs`, `.github/actions/github-app-token/**`, `scripts/fixtures/github-app-kms.mjs` |
| `node --test scripts/native-android-hosted-e2e.test.mjs` | Focused behavior proof for the native Android production canary and dispatcher contract. | Twelve-hour staggered schedule, current-main-only manual recovery, actual execution on every admission including unchanged revisions, committed immutable source policy, fixed non-canceling concurrency, canary-only public orchestration, exact deployed Web/Android SHA and lightweight-tag binding, short dispatch lease, exact private-run receipt, cancellation/execution fencing, and credential scrubbing. Repo Hygiene runs this test. | `.github/native-hosted-e2e-controller.json`, `.github/workflows/native-android-hosted-e2e.yml`, `scripts/native-android-hosted-e2e*.mjs`, shared owners under `scripts/native-ios-hosted-e2e*.mjs`, and `agent-docs/operations/native-android-hosted-e2e.md` |
| `node --test scripts/hosted-orchestration-compatibility.test.mjs` and `pnpm exec vitest run --config scripts/vitest.config.ts --no-coverage scripts/temporal-compatibility-producer-fixtures.test.ts` | Focused behavior proof for the protected public-to-private Temporal compatibility controller and exact-candidate producer corpus: conservative changed-file selection with rename and pagination coverage, same-repository human authority, binding to the exact commit Repo Hygiene tested (a head that moved past it publishes no status and leaves proof to the newer head's run), exact public-head and default-base revalidation, default-branch-only SHA-global status publication, bounded unprivileged fixture artifacts, the trusted-`main` fixture comparison that skips private dispatch only on an explicit match and falls back to the full proof on any failure, every optional system-mailbox frontier, the complete default-processing progress triplet, repository-scoped App-token resolution of private `main` before dispatch, fixed private workflow identity, `main` dispatch with returned run details, exact pre-resolved private-head and first-attempt run binding, final public- and private-`main` movement checks, closed PR-versus-release dispatch modes, bounded exact-id `404` visibility recovery, private-owned Current and traffic-bearing Ramping readers plus the exact dispatched private candidate, producer/reader proof-digest binding, unique successful reader jobs, deterministic Temporal and hosted-release attestations, expected production target-digest binding, and exact accepted-run cancellation. Repo Hygiene runs the controller test and exact producer; repo-tools runs the corpus test. Every public `main` push also creates one Vercel Git production candidate and runs `.github/workflows/temporal-web-deployment-admission.yml` for that exact commit; Vercel must bind its `Temporal Web production admission` job as a production Deployment Check so the current public/private/reader proof and the target-bound exact-main production-core hosted proof for Linq delivery, scheduled reminders, browser smoke, foreground priority, and checkpoint ordering, with standby allocation enabled gate domain promotion rather than relying on a historical PR status. Local production upload and historical promotion/rollback are unsupported; a revert commit is a new admitted candidate. | `.github/workflows/temporal-compatibility.yml`, `.github/workflows/temporal-web-deployment-admission.yml`, `.github/workflows/repo-hygiene.yml`, `apps/web/vercel.json`, `scripts/hosted-orchestration-compatibility*.mjs`, `scripts/temporal-compatibility-producer-fixtures*.ts`, and `packages/hosted-execution/src/reconciliation-facts-wire.ts` |
| `pnpm hosted-local e2e stripe-billing-browser-matrix` | Manual/local or trusted-CI production-shaped billing proof against a dedicated Stripe test sandbox. It drives Murph, Stripe Checkout/Portal, real test APIs, the harness-owned webhook listener, local PostgreSQL reconciliation, Settings projections, a renewal schedule, and web Family activation. It is intentionally excluded from default hosted-local E2E and requires preflighted operator configuration. | `apps/cloudflare/test/hosted-local-stripe-billing-browser-e2e.test.ts`, browser/Stripe/testkit support under `apps/web/test/support/**`, and canonical hosted-local lifecycle |
| `node --test scripts/check-frontend-design-proof.test.mjs scripts/check-pr-changelog.test.mjs` | Tests changelog disposition and rendered frontend evidence. The frontend guard requires supported anchored links and a rendered design-proof section for hosted UI changes; parent review verifies that the evidence represents the changed behavior. | `scripts/check-frontend-design-proof.mjs`, `scripts/check-pr-changelog.mjs`, and `.github/workflows/pr-evidence.yml` |
| `pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-stripe-alert-email.test.ts apps/web/test/hosted-onboarding-stripe-alert-integration.test.ts apps/web/test/hosted-onboarding-logging.test.ts apps/web/test/hosted-onboarding-stripe-webhook-service.test.ts apps/web/test/hosted-onboarding-stripe-event-reconciliation.test.ts apps/web/test/hosted-onboarding-billing-service.test.ts apps/web/test/hosted-family-plan.test.ts apps/web/test/hosted-onboarding-billing-plan-change-service.test.ts apps/web/test/hosted-onboarding-billing-plan-switch-to-pulse-service.test.ts apps/web/test/hosted-onboarding-billing-checkout-route.test.ts apps/web/test/hosted-onboarding-runtime.test.ts apps/web/test/sync-hosted-linq-lines-script.test.ts apps/web/test/hosted-usage-credit-purchase-service.test.ts apps/web/test/hosted-usage-credit-stripe-reconciliation.test.ts` | Focused Stripe failure-alert proof for shared website/Assistant terminal billing actions, including mandatory price reads, customer provisioning, saved-card preparation, Checkout Session creation, Starter-to-paid conversion, paid-plan upgrades, scheduled plan switches, Family replacement-attempt, paid capacity, member-tier, and complete-effect identity, preserved safe request correlation across hosted-error translation, ordinary-Node production line-sync and Stripe-migration runtime imports, the blind-bound final Family redirect read versus unknown public IDs, explicit group-sponsorship recovery versus no-charge reactivation, log-only recovered provider errors, canonical verified payment-failure webhooks, first-attempt reconciliation reporting, replay identity, real Resend request serialization, private-data exclusion, and unchanged billing control flow. | `apps/web/src/lib/hosted-onboarding/{billing-service,billing-plan-change-service,billing-plan-switch-to-pulse-service,family-plan,runtime,stripe-alert-email,stripe-error-fields,stripe-error-log,usage-credit-purchase-service,webhook-service-stripe,stripe-event-reconciliation}.ts` and their focused hosted-web tests |
| `pnpm --dir packages/assistant-runtime exec vitest run --config vitest.config.ts --isolate=true --no-coverage test/hosted-runtime-workspace-entrypoint-system-mailbox.test.ts -t "system mailbox device-sync preserves one canonical schedule event and one durable mailbox item through bounded at-least-once provider replay"` plus `pnpm exec vitest run --config apps/web/vitest.workspace.ts --project hosted-web-sync-settings --no-coverage apps/web/test/hosted-device-sync-due-reconcile-sweeper.test.ts apps/web/test/device-sync-hosted-wake.test.ts` plus `pnpm exec vitest run --config apps/web/vitest.workspace.ts --project hosted-web-store-config --no-coverage apps/web/test/prisma-store-due-reconcile-connections.test.ts` | Focused deterministic device-sync durable-identity, production-v2 snapshot omission and cold restore, bounded at-least-once replay, completion-fence, and quiescence proof at the existing Web admission and hosted workspace/runtime owners. | Web admits one canonical schedule-event tuple at most once per five-minute recovery bucket, re-signals the same durable mailbox item when that tuple remains stale in a later bucket, and never appends a second item. That mailbox item/event already exists in the clean input workspace, which the fixture commits through the production v2 checkpoint bridge. The initial incident pass fetches the mailbox item, issues four distinct read-only WHOOP HTTP method/path classes, writes four artifacts, and creates the machine-local SQLite execution record. Its production v2 post-pull archive plan observes the live store, omits it from the archive, and retains the durable system-mailbox state. The only injected failure rejects that snapshot checkpoint, leaving the clean input ref as the last committed snapshot. At 00:05, the production v2 restore dispatch restores that exact ref without the SQLite execution record, reconstructs from durable mailbox authority, replays the same four classes exactly once (eight requests total), and makes three successful recovery checkpoints. Its retained completion fence is immediately due at 00:05, returns the due-now `device-sync.reconcile` wake, and carries the 06:05 cadence. The completion pass performs no provider requests, makes two successful checkpoints, and publishes cadence only after the durable recovery/completion checkpoint. The 00:10 pass returns idle with no wake and makes one bounded post-publication convergence checkpoint; the 00:15 pass is fully quiescent. Measured incident totals are one canonical schedule event, one durable mailbox item, eight provider requests, eight checkpoint attempts, seven commits, and one injected failure, with no third provider pull or checkpoint after the single 00:10 convergence checkpoint. |
| `pnpm --dir packages/assistant-runtime test test/hosted-runtime-projection-wake-convergence.test.ts test/hosted-runtime-background-wake-convergence.test.ts` | Composed completion proof in the required Host Support `assistant-runtime` coverage shard, discovered by the existing `test/**/*.test.ts` glob. Repeated real snapshot restores must converge with one device revision acknowledgment, bounded projection/publication/checkpoint calls, and no immediate wake after completion. Inject empty scheduler bursts and subsequent real conversation input before completion and during scope discovery, projection delivery, browser replica write/publication, acknowledgment, and the final snapshot. Preemption fixtures must enqueue real conversation input; a bare notification is not evidence of foreground work. | `packages/assistant-runtime/**`; the assistant-runtime package mapping in `scripts/release-verification-plan.mjs` and `.github/workflows/host-support.yml` own CI admission. |
| `pnpm --dir packages/health-commons verify` | Package-local Health Commons verification. Use this for authored Health Commons content, generator, schema, or package test changes. Root acceptance regenerates the ignored catalog for app/typecheck consumers, but does not replace this package-local check. | `packages/health-commons/**` |
| Cloudflare deploy automation and hosted-local config fidelity tests; hosted-local-harness environment tests | Keep the checked-in production scaffold, rendered deploy config and local harness compatibility flags aligned, including `enable_request_signal` for incoming-request cancellation. Run the exact-list deploy/harness tests together with the production/local parity test when a flag changes. | `apps/cloudflare/test/{deploy-automation,hosted-local-dev-wrangler-fidelity}.test.ts`, `packages/hosted-local-harness/test/dev-hosted-local/environment.test.ts` |
| `MURPH_IMESSAGE_ENROLLMENT_TEST_DB_URL="$LOCAL_POSTGRES_URL" pnpm exec vitest run --config apps/web/vitest.config.ts apps/web/test/imessage-mini-app-account-deletion.db.test.ts --no-coverage` | Opt-in real-PostgreSQL proof for bounded Messages credential rotation, lifecycle renewal, and enrollment versus account deletion against an isolated, migrated local test database. The URL guard permits only loopback or local socket targets; the ordinary hosted-web workspace excludes `*.db.test.ts`, and the focused config additionally skips this suite when the dedicated variable is absent. | Repeated enrollment rotates one Messages-owned row while invalidating prior bearers and preserving ordinary sessions; concurrent extension renewals converge on one replacement action bearer and one row; stale-generation self-revocation, re-enrollment after revocation and expiry, plus both deletion-first and enrollment-first serialization orders preserve their fail-closed outcomes |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-ops-app-review-member-postgres.test.ts` | Opt-in real-PostgreSQL proof for the Ops App Review member's split provider/database resolution owner. The suite rejects non-loopback database URLs and runs after migrations. | Deletion after the initial principal lookup is rejected by a later exact-ID Privy authority read; removing or replacing the asserted email or phone in that exact snapshot fails before identity, activation, or consent mutation while normalized-equal credentials remain authorized; an existing deletion receipt plus member deletion committed after the exact read cannot recreate stale authority; receipt-free existing-to-missing drift forces one whole reprepare before a fresh member is created; and an existing private identity under a historical control root succeeds only after preloading before the provider-disabled transaction. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-ops-app-review-game-postgres.test.ts` | Opt-in real-PostgreSQL proof for the Ops App Review game seed and Home refresh. The suite rejects non-loopback database URLs and runs after migrations. | Dry-run writes nothing; apply refuses without a configured review account or while the fixture partner has any phone, email, routing, push or sign-in row; apply writes a settled game with the reviewer's open IOU and a live 30-day rematch whose partner post today stays locked until the reviewer posts; no Linq receipt, mailbox item or push is created by the seed or by the reviewer's post and redeem; an explicit rerun replaces the partner's games while keeping the reviewer's own profile; stale Home shows the advancing live game with no opponent post today; review Home refreshes missing or stale seeds, concurrent requests converge on one pair, same-day reads keep their IDs, ordinary members never reseed, and blocked or failing refreshes preserve Home. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/game-report-block-postgres.test.ts` | Opt-in real-PostgreSQL proof for weekly game report, block, the write-time content check and the Ops review action. The suite rejects non-loopback database URLs and runs after migrations. | A block calls off a live game with no result or tickets, shows each player to the other as having left and drops the game from the blocker's Home; invites, negotiations and rematches fail with `PLAYER_UNAVAILABLE` either way until unblock; the pair's games leave their chat and waiting lifecycle receipts are skipped. A post report hides the post from its reporter only, seals its words, emails one alert with no words or member ids, and repeats as the same report; a failed alert keeps the row and retries. Invite and player reports snapshot the terms or name and photo and can block in the same step. A money stake is refused before storage. Ops review tombstones the post, ends the games, suspends the member and leaves the queue. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/game-groups-postgres.test.ts` | Dark group lifecycle proof requires the isolated loopback `murph_test_*` database after migrations; drop it after verification. | Concurrent lifetime tenth admission and audience ten-open-game limit; no rejoin; activation; stale terms and Day 1 lock wait; cross-zone, DST and offline grace; capped subset/all ties; leave/settle/redeem races; group block/report masks; original-audience rematches; admission-off settlement/deletion and joining after starter deletion. PR 4 adds real HTTP create/edit/leave and stale versions, legacy capability hiding, authenticated preview masks, per-request admission flag, privacy before decrypt/sign, and 10-player/365-day Home/detail measurements at existing collection caps, own film strips during play/settlement, and independent group history caps of twenty groups by twenty-five rounds under 3 MB. The load proof uses synthetic crypto/signing and real PostgreSQL, and prints numeric-only metrics. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/game-storage-migration-postgres.test.ts apps/web/test/game-account-deletion-postgres.test.ts` | Game storage cutover and deletion proof on an isolated loopback `murph_test_*` database after migrations. The migration suite additionally creates and drops its own database, requiring local CREATEDB and `psql`. | Applies actual pre-cutover migration history; converts encrypted pair rematches, invitations, settled games, entries and tickets; compares complete pair views; rejects unclassifiable data atomically; proves SQL checks and the retained entry FK. Creator, non-creator and successive three-player deletions prove private label isolation, deterministic words-owner transfer, stale-plan rejection, frozen settled scores/tickets and deletion of the empty game. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/prisma-database-retry-postgres.test.ts` | Opt-in real-PostgreSQL proof that the shared Prisma client returns visible local saturation as backpressure and retries only ambiguous failures that did no work. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | A contended transaction-start timeout is not retried and never invokes its callback, a discarded transaction start cannot hide a later write, healthy transactions keep their connection, a real pool-checkout timeout on an ordinary non-transaction write is not retried and persists no row, and a transaction that opened and then expired raises the same `P2028` code without being replayed |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/physical-notes-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for member-locked physical-note effect admission and unresolved-effect reconciliation. The suite rejects non-loopback database URLs, uses independent one-connection Prisma clients, and runs after migrations. | Concurrent distinct requests create one `starting` reservation and one unsent blocker with exactly one provider call; concurrent same-key replay creates one row and calls the provider once; accepted-after-blocker and rejected-after-blocker deferred-provider cases atomically settle blocker copy, billing, complimentary release, replay, and later admission; accepted provider evidence survives a simulated local finalization rollback and exact replay restores the same row and paid usage without another create, including when an older unresolved row independently continues to block new sends; a request waiting on the member lock re-reads the oldest unresolved guard and cannot send after another guard is reconciled; equal-timestamp recovery is totally ordered; one accepted recovery input durably replays its stored first-guard result without inspecting the next guard, while a new accepted input can advance that next guard; concurrent original acceptance during a recovery lookup preserves the frozen settled-cost disclosure on replay without duplicate settlement; concurrent same-input requests with different target selectors persist one fingerprint, perform at most one provider lookup, and leave the losing target untouched; and injected recovery-result failures roll back accepted state, paid usage, blocker narrowing, or aged-absence cleanup together before a new accepted input commits and replays the same guard. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/browser-assertion-nonce-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for browser assertion replay admission and bounded hourly nonce retention. The suite rejects non-loopback database URLs, uses independent one-connection Prisma clients, and runs after migrations. | Two simultaneous inserts for one nonce yield exactly one winner; cleanup skips a locked expired row without delaying an unrelated fresh insert, then deletes the expired row after release while preserving the fresh row; and an insert that resumes after same-nonce retention commits past expiry fails closed while restoring the tombstone. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-callback-request-nonce-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for signed hosted-Web callback replay admission and dedicated hourly nonce retention. The suite rejects non-loopback database URLs, uses independent one-connection pools, and runs after migrations. | Real adapter nonce uniqueness errors retain replay rejection without retries; an isolated primary-key concurrent rebuild preserves fresh and duplicate admission while waiting for old snapshots, then finishes with valid indexes. Simultaneous insert-only consumption of one nonce has exactly one winner through primary-key uniqueness; bounded retention skips a separately locked expired row without blocking an unrelated fresh nonce insert, then deletes the expired row after release while preserving the fresh row; a production-shaped 100,000-row expired fixture sustains full 5,000-row batches above a redacted peak-ingress bound with two-times headroom, completes inside the 800-second route ceiling, and keeps twenty independent fresh inserts below the existing five-second operation bound; and same-nonce admission that resumes after retention commits past expiry fails closed while restoring the replay tombstone. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-retention-control-artifacts-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for bounded hosted control-artifact retention and its production consumers. The suite rejects non-loopback database URLs, uses independent one-connection pools, and runs after migrations. | Retention skips a locked expired control row and later deletes it; actual device and Clinical OAuth consumers remain authoritative while their exact rows are locked, and a committed consumed device claim remains with callback finalization; a connected-app callback admitted within the canonical started-owner grace wins against retention at the cutoff; mailbox retirement and Linq diagnostic compaction skip locked oldest work, advance unlocked work, and finish the skipped row after release. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-dirty-reconnect-retention-postgres.test.ts` | Opt-in real-PostgreSQL proof for dirty-payload credential authority across canonical same-account replacement. Run after migrations. | Actual Web-store admission persists one credential-independent and one credential-scoped row; canonical reconnect retains only the independent row; hydration returns that exact payload; and ordinary acknowledgement drains it without replaying the retired credential-scoped work. |
| `pnpm exec vitest run --config apps/web/vitest.config.ts apps/web/test/hosted-device-sync-recovery-sweep-budget.test.ts --no-file-parallelism` | Composed fake-clock proof using the real signed route and all recovery sweep owners, with external and datastore leaves doubled. | One 22-second deadline joins started provider reads, wakes, handoffs and clinical unwraps before the 30-second caller timeout. Old handoffs run first; cancelled probes retain ordinary wakes; slow wakes leave unstarted rows due; clinical cancellation short-retries without failure. No work continues after the response. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.config.ts apps/web/test/clinical-records-daily-sync-postgres.test.ts --no-file-parallelism` | Opt-in real-PostgreSQL proof of clinical daily admission and retry dates after migrations; rejects non-loopback test databases. | Precommit unwrap failure and real member-lock contention use the 14-minute retry without a run or mailbox row. Access, consent and suspension denials take the daily date. Postcommit signal failure retains one queued run and mailbox item; concurrent admission keeps its committed date; expired deadlines leave unstarted rows due. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-scheduled-wake-retention-postgres.test.ts` | Opt-in real-PostgreSQL proof for scheduled-v3 mailbox duplicate recovery after payload retirement. The suite rejects non-loopback database URLs and runs after migrations. | Past deadlines leave due cadence and deferred dates unchanged; later sweeps admit once. Real member-lock contention rolls back near one second and leaves cadence due. Preflight cancellation reaches the real KMS unwrap without advancing cadence. Generic append remains strict. Scheduled recovery accepts a structurally exact first-unhandled row named by the runtime's blocking projection or an exact device-sync continuation independently of the handled frontier. Both sequence orderings prove two owners stay exact through recording and completion alongside another connection's blocker; the composed recovery sweep accepts them without new device-sync or Temporal signals. Missing, completed, malformed, over-cap, never-imported, payload-bearing, structurally changed, or legacy ownership fails closed. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-dirty-admission-consent-postgres.test.ts` | Opt-in real-PostgreSQL proof for prepared dirty-payload admission versus health-data consent withdrawal. Run after migrations. Focused Web tests separately exercise the built-in maximum of two webhook resources, the one-resource companion path, real mailbox-root mismatch replanning, and the provider-closed final transaction. | For webhook and companion lanes, withdrawal-first serialization rejects before classification or sealing; when preparation finishes first outside all locks, withdrawal commits without waiting and the final consent recheck rejects without dirty marker, encrypted payload, companion receipt, or other durable admission state. The maximum-cardinality Web proof also holds peak transaction ownership to one, keeps root preparation and sealing outside both admission transactions, and revalidates the prepared root only inside the final transaction. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-dirty-payload-contract-migration-postgres.test.ts` | Opt-in local-PostgreSQL proof executing the exact dirty-payload contract migration against a temporary table. | Both existing and new boolean classifications survive; omitted and explicit null inserts and null updates fail after contraction; restored null rows make contraction fail atomically without inventing authority. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-dirty-reconnect-consent-postgres.test.ts` | Opt-in real-PostgreSQL proof for reconnect cleanup versus health-data consent withdrawal. Run after migrations. | Withdrawal-first ordering blocks reconnect on the member row and then rejects without decrypting or deleting the credential-scoped payload; reconnect-first ordering holds the same member fence through payload cleanup, makes withdrawal wait, and then permits revocation to commit normally. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-dirty-reconnect-ack-postgres.test.ts` | Opt-in real-PostgreSQL proof for reconnect cleanup versus dirty-payload acknowledgement. Run after migrations. | Acknowledgement-first makes reconnect wait on the dirty marker before payload cleanup; reconnect-first retains the marker through payload cleanup while acknowledgement waits; neither schedule decrypts payloads, and both complete without a marker/payload deadlock and leave the replacement active with processed work drained. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-dirty-account-deletion-concurrency.test.ts` | Opt-in real-PostgreSQL proof for device dirty-state and OAuth callback/disconnect ownership versus account deletion. Run after migrations. | Existing dirty-state cases retain their lock-order proof. OAuth cases show an owner suspension waiting behind an unconsumed callback prevents provider work; a provider-success claim survives admission expiry, the global expiry sweep, and callback replay both before and after suspension before ambiguous revocation ownership transfers to a token-bearing failed connection; failure marking and credential clearing cannot supersede an unresolved refresh lease; refresh-first ordering makes suspension wait and exit before setting `suspendedAt`, while suspension-first ordering makes refresh admission wait and reject before taking the connection lock or starting provider work; after refresh commits v2, cleanup retains and rereads v2 while stale-v1 clearing fails and only exact-v2 confirmed revocation can clear it; ordinary disconnect retains exact encrypted OAuth authority when the registry omits its revoke hook and after an ambiguous revoke, while a confirmed retry alone clears that generation and sets credential kind `none`; a hydrated `none` row skips provider cleanup and completes locally; provider-config revoke failure preserves the credential plus connected sources in nonterminal state, and a confirmed retry alone clears that exact config and disconnects its sources; consent withdrawal selects a legacy disconnected non-none row, counts an ambiguous provider-config revoke as failed, retries that same generation without another consent event, exact-clears on confirmed success, terminalizes child sources on both fail-then-success and first-attempt success, and skips a disconnected `none` sibling; foreign-owner/provider discard cannot mutate the row and exact discard cannot remove a consumed claim; and exact callback-epoch finalization neither deletes a replacement claim nor survives a forced transaction rollback. The terminal authority helper waits for both connection-token and source-status writers before taking its exact snapshot. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-db-spike-resilience-postgres.test.ts` | Opt-in real-PostgreSQL replay for the 2026-08-10 device-sync database spike and the maximum-cardinality runtime-apply path. The suite rejects non-loopback database URLs and requires the current migrations. | Exactly 1,641 compact-only synthetic webhook receipts retain their original 120-second distribution and 31-receipt peak while a compressed 31-wide admission lane overlaps 20 runtime snapshots and 40 foreground reads. That proof caps the application pool at 15, samples PostgreSQL sessions, proves no dirty crypto capability is prepared, uses the canonical final dirty owner, asserts two exact max-one/minimal source-admission projections per receipt, completes every trace and signal without an avoidable stale-preparation response, advances the receipt timestamp monotonically, and drains dirty state without production data. A second replay applies 100 no-op connection updates while 40 foreground reads share a two-connection pool; it proves one owner-filtered set connection read, no prepared source hydration, 100 serial live connection/source reads, no writes, and no PostgreSQL session count above the configured pool maximum. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/device-sync-prepared-webhook-authority-postgres.test.ts` | Opt-in real-PostgreSQL proof for delayed prepared Junction webhook authority revalidation through the production-composed hosted ingress service. The suite rejects non-loopback database URLs and requires the current migrations. | A real Svix-signed daily data event for a pending setup passes through the Junction parser, live exact-source check, hosted Prisma admission, setup confirmation, source receipt, encrypted dirty payload, callback-equivalent source-scoped initial jobs, encrypted mailbox handoff, runtime signal, and trace completion even when dirty state already exists. An established connection whose canonical source row is absent reconstructs one disconnected candidate at the frozen receipt instant and advances it only after the same live provider proof and final locked authority check. An exact source with ambiguous provider status leaves setup and source unchanged, creates no dirty work or signal, and releases the trace for retry. Concurrent callback-equivalent source admission superseding the live proof makes durable daily data retry, then replay persists its exact encrypted payload once before trace completion without a second provider read. Source reauthorization rejects stale epoch work; Google Health freshness and historical coverage are no longer webhook admission gates. A real Svix-signed Apple Health source-registration event is also verified and prepared once. A replacement start held before persistence proves the old signed envelope retries only while the persisted replacement setup is live, then completes only its trace at replacement expiry and preserves that setup on replay. A signed Strava deauthorization from connection A consumed after reconnect B likewise completes only its trace because B's `connectedAt` is later, preserving B's authority and work surfaces. Consent revocation during source cleanup terminally completes only the claimed trace without provider I/O, receipt/source mutation, dirty state, signals, or mailbox work. A source epoch superseding a rehydratable registration event during the one provider read retains the newer state and terminally settles that hint. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/initial-onboarding-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for initial-onboarding rollout compatibility and first-writer-wins serialization. The suite rejects non-loopback database URLs and runs after migrations. | The exact migration SQL backfills existing rows, its temporary default completes a legacy omitted-column insert, the current explicit-null insert stays pending, and independent Web-save/iOS-skip Prisma transactions serialize in both controlled winner orderings without loser preference overwrite |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-execution-usage-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for deterministic hosted usage replay. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | A first writer holds an uncommitted deterministic usage row while an exact concurrent replay waits; both transactions complete after release and the ledger retains one immutable row. Priority-tier first-turn usage persists its basis, immutable pricing snapshot, normalized cost, and settled period total. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-workspace-checkpoint-postgres.test.ts` | Opt-in real-PostgreSQL proof for the Web-owned workspace checkpoint CAS and its atomic set-based mailbox acknowledgement. The suite rejects non-loopback database URLs and runs after migrations. | A successful versioned workspace update returns the successor and replaced snapshot; exact same-user conversation items stamp only within lane, kind, and imported bounds; live gaps stop the contiguous replay floor while expired or retention-old rows do not; system and conversation counters stay monotonic and within append high-water; CAS loss changes no dependent row; and a concurrent committed append is observed as `conversationInputAhead` without rejecting the checkpoint |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-linq-home-routing-postgres.test.ts` | Opt-in real-PostgreSQL proof for hosted Linq proactive-capacity, edit-source, and member-route concurrency. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Current-plus-prior blind source keys serialize prepared edit lineage: three ordered contenders begin from the same snapshot, two lose stale revalidations across the first two commits, and all three append through fresh bounded attempts with the newest correction last; an edit racing an uncommitted ordinary source append sees the retryable missing-source state and resolves the source after commit. The final daily slot admits exactly one claim; concurrent direct-Telegram contact requests converge on one encrypted home-line assignment without a chat binding or proactive-capacity claim; activation, first-contact, reclassification, and participant routing serialize on the member owner; and real Telegram/Linq planners complete in both routing orders for already-active members and for an inbound reclassified after an uncommitted activation, while retaining both bindings and exactly one mailbox item per event |
| `pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-pending-group-setup-fanout.test.ts apps/web/test/hosted-pending-group-setup-claim-crypto.test.ts apps/web/test/hosted-onboarding-linq-thread-route.test.ts apps/web/test/hosted-onboarding-linq-mailbox-root-prewarm.test.ts` | Deterministic pending-setup batching, recovery, and prepared-payload boundary proof. | Exact 32-member ambiguous and selected shapes keep owner statement counts constant; candidate access, managed lines, routing, and recovery attempts use set reads; only eligible private routing values are opened; the selected root finishes before `BEGIN`; crypto, root, signature, provider, and authentication failures preserve the exact row, while authenticated malformed plaintext is deleted only after exact lock and live revalidation; replacement recovery keeps one candidate pin across the fresh-preparation retry; terminal invalid payload alone may continue same-event fallback or ordinary setup handoff. |
| `pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-linq-thread-route.test.ts apps/web/test/hosted-group-store.test.ts apps/web/test/hosted-group-assistant-ask.test.ts` | Focused routed-group materialization composition proof. | The canonical route service invokes the same structural group-store primitive for new Linq and Telegram routes; that primitive creates one unnamed ordinary group and route-owner membership without a vault share while preserving existing group configuration and the user active-access gate. Discovery sees the owner membership, and multiple unnamed memberships remain fail-closed. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage hosted-linq-group-leave-postgres hosted-linq-group-line-move-postgres hosted-linq-group-line-move-producer-postgres` | Migrated loopback PostgreSQL proof for silent local Linq departure and existing line-move behavior. The PostgreSQL runner discovers these suites automatically. | Concurrent departure returns one post-commit target; exact-delete failure rolls the marker back; active games and moves refuse departure; creation, prepared refresh and move adoption cannot revive a left group; markers survive container deletion and full prior-key retirement; Ops requires a full opaque ref and replays without another provider attempt. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-linq-participant-addition-concurrency.test.ts` | Opt-in real-PostgreSQL proof for routed-thread creation and current Linq group lock ordering. The suite rejects non-loopback database URLs and runs after migrations. | Group message receipt versus active-group edit completes in both start orders with one durable new message and one immutable correction. A stale direct visible-signup handoff after group takeover likewise serializes with a signed active-group edit in both orders, sends no personal message, terminates on live route authority, and preserves exactly one correction. Participant additions and removals compose with routed messages in both orders while preserving provider-event uniqueness and staged-versus-consumed context. The mixed-privacy-version Telegram creation race commits exactly one route, synthetic member, activation wake, ordinary unnamed group, and discoverable route-owner membership even when the owner has 25 active profile-name grants; no automatic twenty-sixth grant is created and the loser leaves no partial state. Existing route-rekey cases remain covered, and the shared route owner makes the committed group-state proof apply to future Linq and Telegram creation. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-pending-group-setup-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for the encrypted one-use next-Linq-group transfer envelope prepared before `BEGIN`. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | A 32-candidate replay completes through a one-connection pool with 8 SQL statements for the ambiguous no-sender shape and 13 for the sender-selected locked shape; two simultaneous claims converge on one setup; exact restore and replacement fencing hold; authenticated malformed plaintext is retired while secure-box authentication failure preserves the row; provider-correlated replacement-line authority, rollback, one-use consumption, and owner-delete cascade remain covered without transaction-held KMS. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-companion-enrollment-postgres.test.ts` | Opt-in real-PostgreSQL proof for fresh companion Starter enrollment through the production activation, line-routing, grant, webhook-planning, and mailbox owners. The suite rejects non-loopback database URLs and requires current migrations. | With a healthy line and proactive capacity, enrollment activates the member, assigns that line, stores one activation and one welcome, wakes the exact activation item, sends no Web welcome email, and replays without duplicates. With no assignable line or with a managed line already at its proactive cap, the same flow still activates and grants access with one activation, no route or welcome, and no email; the exact member's later provider-attested direct input on a managed delivery-warning line atomically binds that line and appends one conversation mailbox item, while replay returns the same wake without duplicating the input. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-linq-recent-message-load-postgres.test.ts` | Opt-in real-PostgreSQL proof for Hosted Linq recent line-load derivation and its bounded query plan. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Canonical accepted delivery and inbound-message ledgers count only effects in the inclusive trailing seven-day window, while the exact production query uses both partial `(line, time)` indexes under representative historical load |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-thread-container-participant-reconcile-postgres.test.ts apps/web/test/hosted-group-private-observations-postgres.test.ts` | Opt-in real-PostgreSQL semantics proof for the set-based Linq participant-lease reconciliation and silent-participant growth attribution statements. The suites reject non-loopback database URLs and run the exact production SQL against production tables and transaction-local, production-shaped shadow tables after migrations. | One parameterized reconciliation creates, refreshes, and unremoves known participants while preserving first-seen state and deterministic first-handle selection; it also records blinded current handles that do not resolve to members, then composes that production writer through activation and the production attributor into one idempotent marker. Two connections reconcile distinct containers with the same observation keys in reverse roster order; both participant projections commit and preserve observation timing. Complete rosters soft-remove unseen authority rows, oversized partial rosters do not, and daily attribution excludes ineligible members. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-group-join-outreach-reply-recovery-postgres.test.ts` | Opt-in real-PostgreSQL proof for group-join outreach, reply recovery, and deletion fences. The suite rejects non-loopback database URLs, owns a synthetic secure-box codec for its private-field fixtures, requires no hosted crypto signing keys or seeded control-domain root, and runs in the hosted E2E PostgreSQL job after migrations. | Focused cases prove provider-native replies select the exact older or newer accepted opener when two group intents share one direct chat and an unmatched anchor selects neither; exact reply occurrence and direct outreach correlation survive retries; failed and distinct replies remain independently recoverable; generic/group terminal receipts converge in both orders; phone-bound member creation, opener dispatch, and immediate reply planning serialize on the same participant lock; a committed inactive member still receives the opener, activation and opener dispatch converge in either lock order, and that member's reply retains the exact group-aware signup context; a concurrently accepted group link suppresses a fresh generic dispatch under that member lock; membership appearing before a fresh dispatch forces canonical replanning without a provider call; opener dispatch and account deletion converge with either fence winning; terminal deletion locks its exact sorted hosted-group set before member rows, both group-first and deletion-first interleavings avoid `40P01`, and a changed target set rolls back before destructive erasure; the real Telegram offer-tap adapter uses core-only blind-index identity resolution, terminal deletion converges with either owner first, and a committed Telegram relink rolls the grant back before commit; group-reply deletion races preserve daily suppression until the final live delivery is gone; and provider-body stalls, drain contention, and buffered terminal failure remain bounded and recoverable |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-member-lock-postgres.test.ts` | Opt-in real-PostgreSQL proof for hosted-member Stripe future-claim compatibility, reversal freshness/suspension ownership, and the Privy deletion/authentication handoff. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Seeded future member or Family claims make waiting direct-customer, Family-capacity, Family-authority, and owner/beneficiary account-deletion writers reject without provider entry or partial suspension; full-refund and withdrawn-dispute progress commits and exact replay stays idempotent; two distinct reversals defeat an older restore in sequential and concurrent schedules; terminal Privy cleanup deletes the provider principal and receipt before stale authentication resumes, after which live-provider authority rejects replacement member, identity, and session state |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/clinical-records-account-deletion-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for the Clinical Records callback, scoped domain-root cache, and production account-deletion boundary. The suite rejects non-loopback database URLs and runs after migrations. | A delayed ingress-root prewarm prevents persistence until the exact root is available, then the scoped cache reuses its verified read and decrypt for one atomic connection, generation-1 run, completed intent, and mailbox wake; a post-commit runtime-signal failure preserves the truthful connected redirect and recoverable durable set; callback-first member foreign-key ownership blocks production account deletion until the callback commits, after which deletion removes the committed Clinical Records, mailbox, and member rows; deletion-first member-row ownership blocks the callback before intent completion or mailbox append, commits deletion, and forces the real callback route to fail closed without a surviving connection, run, wake, or runtime signal. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-group-offer-gesture-replay-postgres.test.ts` | Opt-in real-PostgreSQL proof that a group offer gesture is spent once. The suite rejects non-loopback database URLs and runs through the real Telegram callback, Linq reaction, and Linq webhook owners. | An exact replay changes nothing after leave, rejoin, or revocation, including a tap that was an accepted no-op; two Linq deliveries past the outer marker yield one acceptance; a rollback leaves the gesture unseen; outcomes that were not accepted write no receipt; a new tap still grants; a Linq phone or verified email unlinked after actor resolution grants nothing; and receipts survive tapper deletion and cascade with the group. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-telegram-routing-postgres.test.ts` | Opt-in real-PostgreSQL proof for concurrent hosted Telegram routing writes. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | In both writer orders, hosted-member serialization makes identity-only sync and the production webhook planner converge on the exact inbound thread. A completed relink also rejects the stale account before any mailbox write. A redelivered direct update keeps its first owner: after a relink, or across a retained conflict, it appends nothing and returns no pointer; a simultaneous copy blocks on the event lock; the same owner gets its original pointer; an admitted DM is never reinterpreted as a family invite; and a new update from the new owner is admitted. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-onboarding-telegram-activation-postgres.test.ts` | Opt-in real-PostgreSQL proof for direct Telegram ingress racing member activation and same-root randomized route rewrites. The suite rejects non-loopback database URLs, leaves the production root-authority reader unmocked, uses production secure-box sealing for the burst case, and runs in the hosted E2E PostgreSQL job after migrations. | Activation first owns the member row, direct ingress waits on that row without taking root authority, activation commits, and the same delivery then persists exactly one message without a retry; three distinct events prepared from one initial route then serialize across randomized equivalent ciphertext rewrites and all append exactly once without a stale-preparation failure. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-signup-referral-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for durable signup-referral attribution, cap ordering, reward-gate transitions, cross-path admission, public-claim authority fencing, failure rollback, and claim serialization. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Concurrent recovery of one delayed legacy activation creates one receipt and grant with replay suppression; six delayed activations settle oldest-first as exactly five grants plus one cap disqualification; one client holds an earlier activation publication uncommitted while another commits the final $3.50 arm against $7 of prior rewards, then future-stamps that arm and one completed reward to simulate fast application hosts, after which concurrent recovery records one cap disqualification, no signup grant, exactly $10.50 of live commitments, no clawback or stranded arm, and replay suppression; a blocked target-control-root persistence path leaves the strongest referrer row lock available, while suspension and deletion each win the final authority fence and leave no placeholder member, identity, crypto envelope, or invite; failed control-root KMS preparation rolls back all target state and the identical stable link succeeds after recovery; a missing public signup origin returns the retryable HTML landing before any member, identity, envelope, or invite can commit, and the identical link succeeds after configuration recovery; and concurrent claims at the 49-to-50 boundary allocate exactly one member and invite. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-usage-plan-reset-postgres.test.ts` | Opt-in real-PostgreSQL proof for same-period plan-reset capacity epochs, delayed usage accounting, and reset-scoped exhaustion notices. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Both member-row lock orderings converge on zero Edge spend without altering purchased credit: reset-first retains the late pre-reset usage row as uncounted, while usage-first counts the old work before the later reset clears included spend. A stale pre-reset notice candidate fails the locked epoch check and the re-exhausted reset epoch receives a fresh delivery identity. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-ai-usage-overshoot-alert-monitor-postgres.test.ts` | Opt-in real-PostgreSQL proof for the production allowance-overshoot health query. The suite rejects non-loopback database URLs and runs the exact query against a transaction-local shadow table after migrations. | A blocked current zero-cap Starter period with spend stays healthy, while a blocked current positive-cap period above 120% remains anomalous. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-ops-usage-reset-postgres.test.ts` | Opt-in real-PostgreSQL proof for the canonical Ops usage reset and reset-everyone receipt boundary. The suite rejects non-loopback database URLs and runs after migrations. | Single-member reset preserves immutable usage, billing, credit, and notice history while a fresh exhaustion receives a new notice identity. Concurrent same-operation included resets converge on one receipt; later usage survives same-operation replay while a distinct operation intentionally resets it. Wake recovery reads only the confirmed operation's receipts, leaving later paid and exhausted Starter members untouched. Paid, Family-sponsored, and group allowances without a materialized period record one stable skip without manufacturing usage state; reset-first and accounting-first orders preserve the winning locked outcome. Starter recovery preserves prior ledger history, and fully consuming the new grant before same-operation replay creates no second grant, balance, or ledger version. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-usage-plan-transition-bridge-migration-postgres.test.ts` | Opt-in real-PostgreSQL proof for the corrective rolling-deploy usage-transition trigger. The suite rejects non-loopback database URLs and uses an isolated temporary schema. | The migration clears only impossible same-plan upgrade markers, leaves nullable billing-phase writes unstamped, and preserves real paid Pulse-to-Edge transition identity. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-stripe-webhook-entitlement-postgres.test.ts` | Opt-in real-PostgreSQL proof for Stripe webhook entitlement projection, usage-reset wake recovery, and Family-versus-direct Checkout serialization. The suite rejects non-loopback database URLs and runs after migrations. | A signed subscription event records and projects idempotently; direct and Family tier upgrades reset exhausted included usage, retain the exact transition marker across a failed post-commit wake, and complete the same receipt on replay. Family removal and direct-checkout cleanup converge under the owner/member lock order: removal-first preserves direct billing, while cleanup-first holds authority through exact cancellation, refund-or-zero-payment proof, and terminalization. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-usage-credit-postgres-concurrency.test.ts` | Opt-in real-PostgreSQL proof for the shared usage-credit 32-slot admission contract, bounded indexed set-based settlement and bounded replay, beneficiary-first lock order, provider-final reservation release, reversal restoration admission, sponsorship cap and recovery serialization, referral transaction boundaries, installed ledger constraints, and deletion boundaries. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Mixed purchase/referral FIFO settlement keeps grant, purchase, and beneficiary projections coupled; one usage call successfully consumes 32 grant fragments; a corrupt 33-grant fixture rolls back every mutation; fulfillment replaces its exact purchase reservation at the 32-slot boundary while an unreserved referral grant is rejected; exact provider-final terminal actions release only their owned reservation; and refund/dispute restoration rechecks final capacity before receipt binding. Existing proofs retain concurrent purchase-grant replay, beneficiary-before-distinct-payer and member-before-purchase lock ordering under contention, grant/debit and deletion-first serialization, group sponsorship cap-reduction versus explicit recovery, the one-connection direct-personal referral boundary, pre-expiry qualification, replay-safe celebration, validated amount/source constraints, and final-cap contention between group referrers. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-usage-credit-account-deletion-postgres.test.ts` | Opt-in real-PostgreSQL proof for statement-bounded historical purchase detachment during account deletion. The suite rejects non-loopback database URLs and runs after migrations. | The production preflight scans a 512-row already-safe payer history once with zero per-row transactions, then the terminal owner performs exactly one scoped read and one set update; every target advances its reconciliation version exactly once, while a target-beneficiary row and an unrelated foreign-owner row remain unchanged. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-usage-referral-recovery-postgres.test.ts` | Opt-in real-PostgreSQL proof for the bounded usage-referral recovery lane-head selector. The suite rejects non-loopback database URLs and runs after migrations. | A live generic system predecessor is selected once for a lane containing a later referral notification, a retention-old prefix is skipped so the live referral becomes the selected head, and a dominant raw consumed cursor selects the next live row. |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-assistant-ask-retention-postgres.test.ts` | Opt-in real-PostgreSQL proof for the reviewed Assistant Ask mailbox-retention boundary. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Production retention SQL physically deletes the expired request and completion rows while the outbox-carried completion id, delivery key, and expiry still authorize only the fixed terminal copy |
| `DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-production-500-regressions-postgres.test.ts` | Opt-in real-PostgreSQL proof for the reviewed hosted retention and late-runtime-log production 500 repairs. The suite rejects non-loopback database URLs and runs in the hosted E2E PostgreSQL job after migrations. | Retention deletes an expired, already-consumed sequence-less preference row without updating it under the current `NOT VALID` constraint while retiring current rows in place; a diagnostic batch arriving after member deletion returns a truthful zero persisted count only for the exact runtime-log member foreign key |

For PR-bound work, run focused local proof and let required GitHub Actions own
the broad suite on the exact head. `pnpm test:diff` remains an optional local
helper, while `pnpm verify:acceptance` is mandatory before a direct push to
`main` or another shared default branch. If CI fails, reproduce the narrowest
failing owner or scenario locally before expanding to an umbrella command.
The required host-support release gate keeps parity with local acceptance by
consuming `scripts/release-verification-plan.mjs` as its only package and hosted-Web
shard inventory. Six package runners assign every coverage owner exactly once:
CLI and Assistant Engine remain singleton floors, two platform shards divide the
measured long owners, and Health Commons plus Hosted Local Harness remain isolated
until representative release telemetry supports a safe merge. Package commands
stay serial inside each GitHub-hosted two-core runner. Host Support additionally
runs Assistant Engine test files across two isolated Vitest workers; tests within
each file remain sequential. The build/typecheck job remains the sole owner of the prepared Messaging
Ingress, Inboxd, and Hosted Local Harness package-boundary checks. Focused plan and
workflow-policy tests reject missing or duplicate assignments, boundary-owner drift,
or removal from the final aggregator. Composed local acceptance still schedules
Hosted Local Harness after every unrelated package owner and holds it while
Assistant Engine remains active, so their real child runtimes never overlap on one
shared host without reducing earlier package refill.

When either canonical root command is selected, `pnpm test:diff` and
`pnpm verify:acceptance` stay local by default. An explicitly forced remote run
executes the same coverage surface through Crabbox's static SSH provider on a
dedicated macOS account; the command semantics in this map remain authoritative
and only the finite executor changes. Ordinary GitHub
Actions and already-remote invocations stay on their existing runner-local
path. Static SSH routing requires validated command-local host, user, and port
inputs; dispatcher coverage proves they become Crabbox CLI flags but do not
enter its sanitized environment. Focused transport coverage proves static
readiness fails before candidate inspection or installation when `tar`/`zstd` is
absent or incompatible, then proves the remote rebuilds the exact detached base
and staged candidate after Crabbox excludes `.git`. Workspace-verifier contract
coverage proves the `static-ssh` resource plan, caller-override refusal, and
package-before-app/fixture ordering, while macOS wrapper coverage proves
nested runs share one `lockf` and retain exact cleanup and exit status. See
`agent-docs/operations/verification-and-runtime.md`.

Ordinary package, app, and repo-tool Vitest configs share one marked
process-owned temp root. Teardown removes the whole root after success or
failure; a later run recovers only old marked roots whose owner is gone and
which no current-user process uses as its working directory.

Hosted usage-credit coverage is split across focused hosted-web unit
and component tests. `hosted-execution-usage-period-postgres.test.ts` runs with
`MURPH_TEST_POSTGRES_CONCURRENCY=1` and a local migrated `DATABASE_URL`; it
proves two-statement period acquisition, creation/reuse, driver field types,
and committed spending visibility after row-lock contention. The allowance suites exercise enforced exhaustion,
included-first settlement, carryover balance, and crossing-operation behavior;
credit-ledger suites exercise beneficiary-lock call ordering, unique
grants/debits, and projection updates; route and purchase-service suites
exercise app-session/CSRF binding, fixed offers, eligibility, and Checkout
request idempotency. Group purchase-service coverage additionally proves
canonical saved-card selection, durable PaymentIntent binding before
confirmation, exact-intent recovery after an ambiguous confirmation, verified
cancellation before Checkout fallback, account-deletion-before-bind
cancellation, sessionless payer-owned cancel resolution, and group-only card
saving. Family
coverage additionally proves owner/group/member
authorization, use of the Family billing Customer, distinct owner-self target
identity, exact frozen replay after membership changes, per-member Settings
routing, all ordered cross-target conflict directions, and server-withheld
former-member payment capability. Purchase-service tests also remove Family
authority during deferred Stripe creation, exact-key replay, and ambiguous
provider retry recovery to prove that URL and retry capability remain withheld;
page and dialog suites prove payer-wide
offer suppression and status/cancel-only cross-target recovery. Reconciliation
suites exercise live Stripe re-fetch, Checkout-free direct PaymentIntent
success and processing, late terminal direct events after safe fallback,
retryable unbound success events, one-time/subscription dispatch separation,
replay-safe grants, and refund/dispute signed adjustments in both directions
after direct payer detachment; component suites
exercise the Settings dialog selection, redirect, return polling, and error
states. A guarded
real-PostgreSQL suite proves grant replay, beneficiary-first lock ordering,
grant/debit serialization, purchase/referral FIFO over entry-keyed projections,
purchase-only reversal, and deletion-first cleanup. Referral
coverage additionally proves exact threshold boundaries, provider-event
dedupe, next-new-container binding, trusted runtime sender injection,
unlinked-Telegram evidence isolation, dynamic-tool/parser contracts, source
celebration replay, and deletion-time anonymization without group-credit
clawback. Provider-normalization fixtures contain no Linq SDK or Telegram
payload types in the shared policy assertions. That group-credit surface keeps
Stripe mocked; it does not replace the separate hosted-local live billing lane
or a deployed browser smoke for its own product path.

Account-deletion cleanup coverage is split at the ownership boundary.
`hosted-account-data-service.test.ts` proves the encrypted receipt is prepared
before suspension and inserted in the canonical transaction before member
removal. `hosted-account-deletion-cleanup.test.ts` proves receipt-bound
encryption, independent per-target progress, unconfigured-target pending
state, contiguous Temporal cursor recovery, 1,024-runtime convergence without
reissuing a confirmed prefix, bounded concurrency, lease-loss handling, retry
convergence, and batch isolation. Static and real-PostgreSQL migration proof
cover the nullable/default-zero expansion for existing and old-Web rows, the
fail-closed postdrain null precondition, final non-null hardening, and both
receipt deletion guards. The private
workflow machine and replay suites prove deleted canonical state waits
signal-only while pre-patch histories retain their original Activity/timer
ordering. Cloudflare
runner tests prove already-absent state is idempotent and full Durable Object
storage is erased only after R2/container cleanup. The shared control-client
suite rejects legacy responses without explicit `deleteAllCompleted` evidence,
and cleanup tests prove never-resolving provider targets return pending at the
attempt deadline. Participant-lease unit,
entitlement, allowance, group-email, and routed-Linq suites prove one seven-day
predicate and that current inbound can advance only an existing nonremoved
relationship.

Linq edit coverage is split across the same owners used in production. Shared
ingress tests lock the `2026-02-03` payload contract and text-omitting
minimization. Hosted Web planner and mailbox tests cover private source
correlation, direct/group authority, replay, ordering, part bounds, the
five-edit cap, missing-original retry, and side-effect isolation. The mailbox
preparation suite proves one max-seven item-plus-sidecar query over at most two
privacy versions, exact snapshot revalidation after sorted locks, one prepared
decrypt batch with no per-row rereads, and no append-root preparation for the
seventh sentinel row. The edit-service composition suite proves both the
six-historical-root limit shape and the appendable five-history shape prepare a
distinct active root before the sole transaction, use one historical metadata
batch plus one active-root read, keep KMS concurrency at four or fewer, repeat
one snapshot read after sorted locks, run live authority inside the transaction,
and reuse the prepared active root for an accepted append. Crypto-owner tests
prove cache-only missing/binding/mixed-failure behavior, sibling draining, and
master/caller-copy zeroization without new metadata or KMS work. Webhook tests
prove the
six-attempt bound succeeds after five consecutive mismatches, fails closed on a
sixth, preserves a required preparation failure, and retains blind-only direct
authority; the real-PostgreSQL suite proves three contenders survive two stale
snapshots and commit in event order. Hosted
execution, assistant-runtime, and assistant-engine tests prove the trusted edit
marker stays separate from user text, survives mailbox import, joins an
eligible live turn, and renders explicit correction semantics in both prepared
and captureless prompts. The local Linq tunnel test locks the versioned edit
subscription without treating local provider traffic as a routine CI
dependency.

### Sleep summary response cards

Focused contract proof is `packages/contracts/test/sleep-summary-card.test.ts`.
Query wake-date, eligibility, recovery and SDNN coverage lives in
`packages/query/test/wearables-sleep-card.test.ts`; synthetic provider mapping,
tool admission and sleep skill routing live in
`packages/assistant-engine/test/sleep-summary-card.test.ts`.
Operator text, transcript, Telegram, exact Swift HTTPS fixtures and sleep-only
static-by-default delivery with an exact per-member native flag are pinned in
`packages/operator-config/test/sleep-summary-card.test.ts`.
`apps/web/test/imessage-sleep-summary-card-image.test.tsx` renders real PNGs and
proves strict pre-font rejection; `og-assets:runtime-check` probes envelope 8.
The production-renderer study is `/design?tab=components#imessage-sleep-card`.

Run the four real-Codex journeys independently with
`pnpm test:assistant:live -- --test "<exact name>"`:

- `sleep card: general sleep question attaches the host-built card`
- `sleep card: specific deep sleep question answers in text`
- `sleep card: compound sleep and training question stays text`
- `sleep card: missing night answers truthfully without a card`

These use synthetic canonical vaults and production prompt/tool contracts.
Inspect actual reply prose and attachment counts; routine CI keeps live calls
opt-in. iOS decoder/layout proof and actual handset delivery remain separate.

### Codex tool input contracts and CLI upgrades

Automation cron authoring is covered by
`assistant-automation-model-input-schema.test.ts` and
`assistant-dynamic-tool-failure-boundary.test.ts`: combined calendar-day and
weekday restrictions are rejected before the owner port, with repair guidance;
canonical cron semantics and non-schedule legacy edits remain supported.
Focused live proof uses
`-- --test 'changes a finite calendar reminder to weekdays while preserving its cutoff'`
and verifies one inspected, versioned edit, a next occurrence after the weekend,
the preserved expiration, and a truthful confirmation.

The tool-contract suite inventories all exported and route-only registrations
(currently 56) across eager native, deferred native, and code mode. It compares
complete canonical JSON from the actual provider boundary and separately checks
generated automation, nutrition, and personalization declarations. A catalog-wide
guard rejects empty named-property schemas; intentionally generic connected-app
arguments and no-argument tools remain supported. The pinned Codex converter can
still shorten deep automation native parameters and code-mode types, so the full
JSON supplement remains required. The mixed-mode condition-reminder journeys check
the complete discovered supplement and exact saved reference, not shortened native
reference-item fields.

Focused live personalization proof uses
`-- --test 'saves sentence-case preference'`: one sparse saved tone update, no
persona/voice rewrite, no progress chatter, and a truthful confirmation. Existing
`-- --test 'uses one canonical nutrition context read for date-window'` covers
one valid nutrition card from canonical saved data without Goal mutations.

Automation editing has a focused real-App-Server regression in
`assistant-codex-tool-input-contract.test.ts`: generated code-mode declarations
must expose a required string `expectedUpdatedAt`, typed lookup/instructions,
and the original canonical readback guidance. Schema tests retain the exact
runtime document and reject a missing version before the automation port; the
failure-boundary test proves the model receives an actionable inspect-and-copy
repair. CLI automation coverage verifies compact inventory retains `updatedAt`
without losing pagination or its payload reduction.

Run each synthetic live journey independently through `pnpm test:assistant:live`
with `-- --test 'quick single edit'` or
`-- --test 'several edits.*uses inspected versions'`. They use production prompts,
the automation tool, and versioned fixture ports; assert one inspect/patch pair
per record, no invalid calls or duplicate writes, and zero versus one early
progress update. `instruction-budgets.test.ts` holds the size ceilings for the
tool catalog and each prompt route.

`packages/assistant-engine/test/assistant-codex-tool-input-contract.test.ts` is a
default-on, credential-free regression gate under the existing package
`test/**/*.test.ts` inclusion and normal package/PR CI. It starts the REAL pinned
App Server against the loopback Responses stub, not a serializer substitute.
Eager native declarations, deferred native search results, and forced code-only
`ALL_TOOLS` metadata are compared against complete original canonical schemas.
The automatically collected catalog includes exported registrations and actual
resolver variants (boolean capability gates and direct/group progress modes),
including follow-up, maintenance memory, group configuration/challenge/progress
and both shared-read variants. Route alternatives sharing an identity run in
separate batches; admission is never broadened to make a test pass.

Automation structural admission also runs the advertised JSON through Ajv 2020
with standard format validation and compares accepted/rejected fixtures with the
production argument parser. Every action needs an accepted fixture; cases cover inspected
versions, nested references/schedules, types, enums, formats, uniqueness, and bounds.
Personalization checks every advertised enum value and invalid field types against
runtime admission; all 32 persona-pair/presence combinations also validate the
complete advertised schema. Ajv and its format plugin are test-only dependencies
at versions already present in the lockfile. These tests do not claim full
schema/parser equivalence: runtime-only refinements retain their dedicated tests.

The fixture covers small documents and documents above the current compaction
threshold, reference scopes/definitions, nested arrays/objects, compositions and
conditionals, bounds, patterns/formats, enum/const/default/nullability, required
fields, additional properties and descriptions. Negative checks corrupt ACTUAL
captured documents, not idealized hand-authored provider output. Generated
metadata is read in bounded, contiguous chunks with exact identity, total-length
and completion checks before full-document equality. The test does not require
native keywords to remain missing: upstream preservation improvements are valid.
The extracted `test/support/codex-scripted-provider.ts` owns only the existing
local fake provider and isolated fixture setup; production still owns process,
thread, native routing, validation and effects.

Run from the repository root with the workspace's supported Node/pnpm and
installed pinned dependencies (the existing catalog helper also requires `jq`):

```sh
pnpm --dir packages/assistant-engine exec vitest run --config vitest.config.ts --no-coverage \
  test/assistant-codex-tool-input-contract.test.ts \
  test/assistant-codex-scripted-runtime.test.ts \
  test/assistant-codex-turn-planning.test.ts test/codex-thread-instructions.test.ts \
  test/assistant-codex-runtime-config.test.ts test/assistant-codex-runtime-tools.test.ts \
  test/assistant-codex-runtime-process.test.ts test/assistant-codex-runtime-recovery.test.ts
pnpm --dir packages/assistant-engine typecheck
pnpm exec vitest run --config apps/cloudflare/vitest.node.workspace.ts --no-coverage \
  apps/cloudflare/test/codex-openai-egress-conformance.test.ts \
  apps/cloudflare/test/container-image-contract.test.ts
```

The credential-free `assistant-codex-websocket-stall.test.ts` suite runs a
native binary through a local WebSocket fault proxy. It proves warm-socket silent
stall detection, one native HTTPS fallback, sticky transport reuse, explicit-close
recovery, and post-acknowledgement idle recovery. Short cases run in the ordinary
assistant-engine lane with the unpatched npm helper. With
`MURPH_TEST_CODEX_COMMAND` pointing at the deployed patched binary, as the
permission-sandbox lane does, it also proves the 15-second acknowledgement bound
and that an acknowledged response may stay quiet beyond it:

```sh
MURPH_TEST_CODEX_COMMAND=<patched-codex> \
  pnpm --dir packages/assistant-engine exec vitest run --config vitest.config.ts \
  --no-coverage test/assistant-codex-websocket-stall.test.ts
```

The same suite proves WebSocket instant steering: the binary sends
`response.interrupt` with `discard_partial_items` for a responses-lite model, a
discarding provider yields only the steered reply, and a provider that ignores
the request falls back to the queued result with the completed stale segment.
`assistant-codex-scripted-runtime.test.ts` owns the HTTP/SSE side through a
stub that streams unfinished text and records dropped responses: preemption,
the explicit-disable baseline, rapid successive steers, empty, media-only, and
no-reply replacements without stale text, a steer past a slow in-flight nested
tool with one effect, and interrupted (`code_mode_interrupt` true and false),
no-reply, and normal-completion patterns in which a yielded cell's later nested
Murph tool call never reaches the next turn. Run them with
`-t 'unfinished|instant steering|rapid successive|media-only reply free|steered no-reply|slow in-flight nested|no-reply code-mode cell|never carries a yielded cell'`.
These run on the npm helper in the ordinary lane. The permission-sandbox lane
also runs the WebSocket cases and the SSE preemption, explicit-disable, and
empty-reply cases against the extracted patched binary, because the native
patch owns config loading and the Responses WebSocket client.

The Cloudflare `codex-websocket-passthrough.test.ts` runs the pinned binary
through production interception and real local workerd fetch coupling. It proves
one connection across a 35-second gap, native recovery after an upstream close,
and HTTPS text fallback when image access denies an opaque socket. The Workers
`runner-egress-websocket-passthrough.test.ts` proves unchanged upgrade identity,
bidirectional traffic, and fail-closed handshake admission. These synthetic
fixtures require no provider credentials; they do not reproduce the managed
Containers outbound proxy or prove production model health.

The planner characterization retains its pre-adapter identity projection only
for the existing broad snapshot; it separately asserts the new fingerprint
against actual `thread/start` declarations with an independent hash oracle.
Direct/group rollout cases use real pre-fix fingerprints, not arbitrary bad
hashes, and prove one bootstrap followed by normal resume for both current and
legacy route identity. Do not update unrelated snapshots to hide contract drift.

For complete first-request payload measurements, run this opt-in local-only
experiment after deterministic proof:

```sh
MURPH_MEASURE_SHARED_SCHEMA_INPUT=1 pnpm --dir packages/assistant-engine exec vitest run \
  --config vitest.config.ts --no-coverage test/assistant-codex-scripted-runtime.test.ts \
  -t 'shared schema: complete first provider input'
```

All four private/group × native/code-only pairs use production prompt builders,
the same canonical route tools, and the current PR3059 card recovery paragraph.
Only the baseline uses a test-local adapter ablation; both phases run actual
Codex conversion. Logs include complete raw wire UTF-8 byte counts/digests,
complete decoded-request counts/digests (only `prompt_cache_key` excluded),
registered/eager/deferred counts, registration JSON bytes and observed deltas.
The equality projection normalizes only enumerated transport identities and
compares all remaining content after removing exactly the derived suffixes.
Deferred contracts must not become resident. No exact Terra tokenizer is
configured: token values remain null, and scripted usage is not tokenization.
No zero-delta or full-duplication-is-free assertion is permitted.

Retain the existing four card journeys, then run only the focused non-card
companion through the authenticated local Terra subscription, with fake effects:

```sh
pnpm test:assistant:live -- --test 'compact-table debug: .*nine separate items.*native'
pnpm test:assistant:live -- --test 'compact-table debug: .*nine separate items.*code-only'
pnpm test:assistant:live -- --test 'compact-table debug: .*concise comparison.*native'
pnpm test:assistant:live -- --test 'compact-table debug: .*concise comparison.*code-only'
pnpm test:assistant:live -- --test 'canonical song limit.*Sol code-only'
pnpm test:assistant:live -- --test 'canonical song limit.*Luna deferred mixed' --model gpt-6-luna
```

The song journey uses production prompt layers and a complete isolated owning
flow (the song owner permits this instead of a skill read). No numeric tool
limit is inserted into that flow: the model must read its contract, shorten an
explicitly authorized over-limit request, generate once, and truthfully state
the actual duration. The fake generator returns one synthetic attachment; all
other effects are forbidden, canonical/write-operation snapshots are unchanged,
and the full synthetic reply is printed for parent `Ready`/`Hold` review. CI
leaves the live gate unset. Protocol tests also inject invalid song bounds and
prove zero generation before one valid correction, in native and code-only modes.

**Version-update contract:** keep package/workspace pins, the runner-image pin,
and existing egress/source/runner parity owners authoritative. Every Codex bump
must pass this default-on runtime matrix and the existing parity suites, then
record the focused capture deltas and review any changed exposure/metadata.
Do not bless missing keywords, reduce the canonical oracle, update snapshots
blindly, switch the stable pin to alpha, add a production bypass, or replace the
real binary with a fake. This change adds no alternate-binary mechanism; use the
existing pin/update workflow for separately authorized prerelease evaluation.
Execution results and payload numbers must be recorded by the parent at the
candidate head; the implementation patch itself is not passing runtime evidence.

Assistant-behavior changes use
`pnpm test:assistant:live -- --test "<unique test-name pattern>"` after their
deterministic prompt/tool/effect proof. The guarded runner selects only
`assistant-codex-real-e2e.test.ts`, requires a focused Vitest name pattern, and
defaults to the authenticated local Codex subscription with
`gpt-6.2-sol`. Its harness unit tests prove that subscription mode leaves
`CODEX_HOME` unset, passes only the minimal normal-home environment, and cannot
silently replace the existing isolated provider-key mode. Live scenarios print
only synthetic reply evidence for human UX review; routine CI keeps the live
gate unset and makes no paid request.

The deterministic canonical journey fixture contract invokes the shipped CLI.
Host Support prepares built runtime artifacts before its `cli` and
`assistant-engine` package coverage shards. Tag release uses the root
`test:packages:coverage` entrypoint, which already prepares those artifacts
before every shard.

The live Codex suite has no scheduled CI lane. All live journeys, including
canonical meal persistence across restart/restore, recurring reminder lifecycle,
and group privacy/quiet behavior, remain available through the focused local
`pnpm test:assistant:live` runner. Local authentication and verification
boundaries are owned by `agent-docs/operations/verification-and-runtime.md`.

## Current CI Workflows

The [Host Support workflow](../../.github/workflows/host-support.yml) and
[workflows directory](../../.github/workflows) define CI commands, platforms
and required checks. The Linux Web build measures cgroup memory against the Vercel Standard
budget. Exceeding the advisory budget warns and preserves the build exit
status. Missing accounting fails the guard. The [Production
build memory guard](../../apps/web/README.md#production-build-memory-guard) owns the limits.

- The bundle lane remains the byte-budget authority: it runs on native `ubuntu-24.04` x86_64, uses pinned checkout-action `path` support for isolated candidate/base siblings, installs each checkout from its own frozen lockfile, and executes the full `pnpm --dir apps/cloudflare runner:bundle` production assembly in both. Pull requests use the exact GitHub merge candidate and directly prove its event candidate/base/head identities before checking out `HEAD^1`; `main` pushes compare the exact pushed commit with that commit's direct first parent. The ordinary bundle assembly still enforces the absolute entry-chunk and static-startup-closure caps. `scripts/check-runner-bundle-budget-ci.mjs` owns the total-output measurement and rejects only growth above `max(96 KiB, floor(1% of exact base total))`, with base/candidate/delta/allowance/excess and largest candidate outputs in failure diagnostics. macOS bundle measurements remain diagnostic rather than budget authority.
- The same native-AMD64 bundle job runs `scripts/check-container-latency-ci.mjs`
  against those exact base/candidate checkouts. Three alternating samples in
  fresh network-disabled one-vCPU Docker containers guard real packaged Node
  hydration, an 8,000-event mixed-zone import, and an incremental import against
  that history. Required canonical readback and semantic/replay/correction proof
  accompany median CPU and wall-time comparisons. The focused Node tests prove
  threshold boundaries, malformed-output rejection, lifecycle-log handling,
  required-job wiring, and exact created-container cleanup. When both revisions
  have byte-identical base image sources, both sides run on one shared published
  base image and the job does not compile native Codex; a failure on a published
  image that predates the source retries on each checkout's exact image. See
  [the benchmark contract](../../packages/core/bench/README.md#required-one-vcpu-regression-check)
  for budgets, reproduction, and limits; this is not production sizing approval.
- The release plan's `vitestShards` count splits the CLI, Assistant Engine and Assistant Runtime test files across that many runners with `vitest --shard i/n`; every file still runs once with the same isolation and worker settings, and `scripts/release-verification-lanes.test.ts` requires each split to own slices `1/n` through `n/n` exactly once.
- The runner-bundle total-output gate measures the independently emitted vault
  CLI `.bundle` and runner entrypoint `dist-bundled` roots separately. Each
  surface receives the existing `max(96 KiB, floor(1% of exact base total))`
  relative allowance, so shrinkage in one cannot subsidize growth in the other.
- The isolated Cloudflare jobs in `host-support.yml` run
  `pnpm --filter @murphai/runtime-state build` after dependency installation and
  before `pnpm --dir apps/cloudflare verify`. Host support keeps pinned Codex
  upstream-source verification before this build. The bundle fixtures copy the
  installed public timing exports; typechecking does not emit them. Preparation
  finishes before verification's parallel test lanes, never from a test body.
- The private `cobuildwithus/murph-cloud` repository owns the Temporal worker's
  cross-repository hosted-local integration matrix, package verification, and
  protected post-CI Render deploy. Public Murph intentionally contains neither
  the worker implementation, Render Blueprint, deploy hook, nor Workflow
  bundle; public CI proves the contracts and external-worker harness only.
- The private hosted-orchestrator-temporal package build is a
  production-bundle memory gate: it rejects a Workflow bundle above
  2.25 MiB, missing inline source-map dependency evidence, or containing the
  broad contracts/vault-share source closures. Package tests separately lock
  the failure modes and the explicit 100-Workflow reusable-V8 cache policy.
- `.github/workflows/cloudflare-runner-base-image.yml` runs only on protected `main` pushes or manual dispatches from protected `main` and publishes stable and source-fingerprinted GHCR native runner base image tags through `pnpm --dir apps/cloudflare runner:docker:base -- --push`. The workflow grants `packages: write` and deliberately has no pull-request trigger.
- Private `cobuildwithus/murph-cloud`'s `Public Murph Integration` workflow runs focused hosted-local E2E jobs on GitHub-hosted Ubuntu for every private pull request and `main` push. One private JSON manifest owns the scenario groups used by automatic full integration and by the public cross-repository coverage guard. A shared preparation job builds the hosted-local runner bundle, workspace `dist` outputs, and production hosted-web dist once per run with `MURPH_RUNNER_BUNDLE_BUILD_CONCURRENCY=4`; scenario-group jobs download those artifacts and use `--no-bundle`. Each group passes one or more named scenarios to a single `pnpm hosted-local e2e` suite invocation. The suite runs scenarios serially, keeps dedicated/test-control scenarios isolated, reuses generated artifacts plus the current-build runner image and smoke proof where isolation allows, and owns final image cleanup. This avoids rebuilding the same image and rerunning the same smoke proof between compatible scenarios. Before that expensive assembly boundary, `packages/device-syncd/test/package-boundary.test.ts` walks the runner runtime-config static source graph and fails if provider runtime modules, importer modules, or the Junction SDK enter the boot closure; bundle assembly keeps the final esbuild-metafile guard as the authoritative packed-artifact check. The routine Linq reminder/onboarding leg uses the explicit fast-gate profile on pull requests and `main` for the scheduled reminder's 90-second setup lead and 1ms idle checkpoint. The onboarding scenario uses the shared hosted-local harness checkpoint default to prove signup welcome seeding, foreground completion, and deterministic managed archival, while the sibling Linq reminder scenario retains the timed alarm-to-provider-to-Linq send proof. The protected deployment gate does not set the reminder fast profile; its full profile preserves the production-like 10-second idle checkpoint and uses the same 90-second setup lead so checkpoint/wake preservation work still leaves more than the enforced 5-second Temporal scheduling runway. The declared matrix legs preserve the established provider, messaging, checkpoint, webhook, device-connect, and Temporal scenarios while adding deterministic same-wake Linq batching, canonical-receipt recovery, snapshot-publication fallback, shutdown checkpoint ordering, retryable-outbox restart, usage-limit ambiguity, Linq group/home-line authority, Family sponsorship, unknown first-contact fallback, vault approval resume, Retell call results, computer handoff roundtrips, and the foreground reply priority gate. The Junction wearable direct-resource replay is a 35-minute leg in this shared-artifact workflow instead of rebuilding the runner bundle in a standalone workflow; its proof also covers signed-webhook retry semantics, historical-backfill evidence, and device-activity experiment adherence with a single non-nagging Linq nudge. The shared bundle includes the E2E parser toolchain; `linq-webhook-audio` proves the Worker-mediated Workers AI transcription path through the container parser drain, remote-transcription provider, and `murph-transcribe.worker` egress handler with the deterministic fake `AI` binding. Every leg provisions loopback `postgres:17` from `public.ecr.aws/docker/library/postgres:17` with an explicit `pg_isready` probe, installs the pinned Codex and Temporal CLIs, uses deterministic CI-only hosted-web placeholders, avoids GHCR authentication before PR-controlled code, uses anonymous public runner-base pulls, and always uploads its focused log plus redacted hosted-local `state.json` files. The always-run `Temporal orchestration E2E` job depends on the shared bundle and complete scenario matrix, including the Junction replay leg, and fails when either prerequisite fails, is canceled, or does not complete. It is the private repository's stable cross-repository integration gate. The separate `release_admission` dispatch accepts only current public and private `main`, selects the five canonical `production_core` lanes (Linq delivery, scheduled reminder, hosted-web browser smoke, foreground reply priority, and foreground checkpoint ordering), forces and observes standby allocation, runs the live-reader proof in isolated protected jobs, and emits five unique successful lane receipts plus the exact-pair hosted release digest consumed by public production admission. Every receipt binds the same requested digest; omitted, skipped, failed, duplicated, or stale lanes fail closed. Private scope support must deploy before the public controller, which never falls back to foreground-only proof. Public pull-request compatibility remains fixture-only. The local aggregate `pnpm --dir apps/cloudflare test:e2e:local` also runs the Workers-runtime lane through `test:e2e:workers:local`; CI keeps that narrower Workers proof inside `apps/cloudflare verify` / `test:workers` rather than duplicating it in every hosted-local leg.
- Scheduled Telegram delivery has its own required full-integration scenario,
  `telegram-scheduled-reminder`; the `telegram` first-contact alias does not
  satisfy it. `packages/hosted-local-harness/src/cross-repo-ci.ts` resolves the
  public requirement against the private selecting manifest, and
  `scripts/check-hosted-local-cross-repo-ci.test.ts` rejects first-contact-only
  selection. The real journey saves current automation-tool input, restores its
  scheduled wake and observes direct and group provider sends without manual
  nudges. Fixture save acknowledgement alone is insufficient. Ship a public
  fixture prerequisite before the private selecting change, prove that exact
  selected public source, then merge the public requirement. This full lane runs
  on private PRs and main pushes; public production admission retains its
  separately bounded two-lane production-core contract, and the private nightly
  proof owns the reminder, foreground, and Codex cache-prefix journeys.
- Live consumer compatibility is independently enforced at hosted activation.
  `apps/cloudflare/DEPLOY.md` owns the signed serving-Web audience and runtime-log
  admission protocol. Its actual parser/encoder witnesses reject unsupported
  deployed/candidate pairs; current-checkout tests, container convergence and
  Temporal compatibility each prove different boundaries. A new independent
  protocol obligation needs corresponding evidence at its deployment owner.
- Run focused hosted-local scenarios through `pnpm hosted-local e2e <scenario>`.
  Their independent Web, Worker, runtime, database and provider-stub boundaries
  exercise delivery and recovery. Read the scenario assertions for completion
  evidence. A stubbed acceptance cannot establish a live provider outcome.
- After hosted scenarios initialize the schema, the Linq route-authority matrix leg runs the focused real-PostgreSQL proofs for deterministic hosted usage replay, both participant-addition route-row orderings, the canonical chat-ownership-before-route-row order shared by usage-limit dispatch and route-key convergence, and device-sync exact-payload plus companion-receipt lock order against concurrent account deletion.
- `hosted-linq-live-invite-source-ref-{migration,postgres}.test.ts` owns the
  signup-link failure-liveness proof. The static lane pins the one concurrent
  live-template `text_pattern_ops` index. The opt-in local PostgreSQL lane seeds
  dominant unrelated live invite history, requires both scalar probes to use
  that index before their existence bound, excludes attempt six from the
  five-attempt identity contract, and proves two digest-specific terminal
  failures serialize through the member owner so daily suppression releases
  only after the last live identity. A later delivered receipt restores the
  marker, while an older failed receipt remains stale.
- That matrix starts from the hosted-local harness's intentional `prisma db
  push` schema. The usage-credit PostgreSQL suite therefore applies the exact
  checked-in detached direct-payment migration before creating fixtures, so
  its positive detachment and missing-proof rejections exercise migration-only
  constraints instead of silently testing the unconstrained Prisma schema.
- Vercel deploys of `apps/web` use the checked-in Vercel build command
  `pnpm release:production:migrate && pnpm build`, so the guarded migration
  wrapper still runs automatically on main-branch production deploys while
  preview/non-main builds skip through the wrapper guard. The generic
  `pnpm --dir apps/web build` script is non-mutating and does not run production
  migrations. The guarded predeploy migration entrypoint uses
  `DIRECT_DATABASE_URL` when present, requires it in Vercel production,
  preflights the app-session signing key plus configured HTTPS public origin by
  constructing and parsing the signed group-funding recovery URL, rejects
  known pooled Postgres ports such as `6432` and `6543`, blocks destructive or
  incompatible Prisma migration SQL outside the frozen hosted web migration
  history set ending at `20260707170000_drop_stale_linq_recency_columns`,
  regenerates the
  hosted web Prisma client after migrations, and runs the hosted Linq DB
  configured-line sync/readiness check so DB-backed Linq assignment cannot
  deploy without a configured, enabled line or with a stale generated client.
  The check ignores line delivery health and provider reputation, which a
  deploy cannot change and which assignment and egress enforce at runtime.
  Production deploy sync skips provider inventory; provider inventory remains on
  explicit operator/contact-card paths. Normal production Prisma migrations must
  remain backward compatible with the currently deployed app because a
  successful predeploy migration can outlive a later build failure. Required
  columns, renames, `SET NOT NULL`, and incompatible type changes require
  expand/backfill/switch/final-cleanup sequencing; only final cleanup belongs in
  `apps/web/prisma/contract-migrations`. The exact detached direct-payment proof
  migration is a tested backward-compatible exception: migration-guard tests
  restrict it to its constraint replacement, static migration tests pin the
  required shape, and the opt-in real-PostgreSQL suite proves sessionless
  fulfilled detachment succeeds while missing PaymentIntent or Charge lookup
  proof is rejected. The group-sponsorship $50-cap migration is likewise a
  tested backward-compatible exception: it replaces the existing cap check
  with a strict superset before the new Web build can write the added value,
  while every old writer remains valid. Destructive hosted web contract cleanup
  is applied by `.github/workflows/hosted-web-contract-migrations.yml` after a
  successful Vercel-originated completed production deployment status; that
  workflow skips the production job for an older commit on `origin/main`,
  rejects a revision outside main history, and checks out the exact current
  SHA for deployment proof. It fails when that tip is not serving through the
  configured production base domain, and proves the event's exact ready
  production deployment id behind every paginated production project domain.
  It waits `HOSTED_WEB_CONTRACT_MIGRATION_DRAIN_SECONDS` seconds for prior
  production function executions to drain, repeats the current-commit and full
  domain-set proof before exposing the database secret, rechecks main after
  the final Vercel proof immediately before SQL, and supports manual dispatch
  with `deployed_sha` plus `deployment_url` for the same exact-deployment proof
  path. This lane allows independent production events so stale events cannot
  replace valid pending runs. It requires GitHub Actions values for
  `HOSTED_WEB_VERCEL_TOKEN`,
  `HOSTED_WEB_VERCEL_PROJECT_ID`, `HOSTED_WEB_PRODUCTION_BASE_URL`, and
  `HOSTED_WEB_DIRECT_DATABASE_URL`. The shared production migration URL resolver
  removes Prisma-style `sslcert=system`, `sslkey=system`, and
  `sslrootcert=system` markers before handing Postgres URLs to raw `pg` clients.
  The first production Web deployment containing the exact-deployment verifier
  is the postdeploy verification rollback floor: the current workflow executes
  the deployed checkout, so a synthetic pre-floor tree must fail on the missing
  verifier before database authority or migration execution, while a
  floor-or-newer exact match must complete the two domain proofs and the final
  pre-SQL proof.
  After contract cleanup applies, the rollback floor is the first deployed Vercel
  commit that no longer reads or writes the dropped schema shape; rollback below
  that floor requires DB restore/re-expand or a forward deploy. Cloudflare
  `container_rollout=immediate` is not applicable to this Vercel-only lane; the
  bounded drain wait and final alias check own the old-function window.
- Hosted Linq weighted line-planning coverage is owned by the focused hosted-web
  tests for routing policy, canonical direct/group load derivation, home and
  proactive outreach selection, canonical thread-route refresh/repair, and the
  bounded account-projection backfill. Thread-container route coverage also
  proves synthetic-id and four-domain candidate preparation happens before
  `BEGIN`, prepared control and mailbox roots keep route/container and activation
  mailbox crypto from requiring in-transaction KMS, the version-independent
  raw-thread lock serializes creators across privacy-key write versions, the
  versioned unique identity remains a conflict backstop, and a changed route
  receives one fresh prepare-before-transaction attempt. The migration
  guard proves the nullable projection column and index remain additive.
  Assertions keep the 5,000 soft assignment target distinct from the provider's
  7,000 combined daily traffic guideline and must not introduce a runtime
  traffic rejection path.
- Automatic approval-outcome mailbox emission is unconditional. The first
  compatible Cloudflare/runner bundle and the first web bundle serving the
  action-approval read route are permanent rollback floors. Keep web at that
  floor or newer while compatible runtime or pending approval work can depend
  on the route; removing the web floor requires a separate migration or forward
  runtime. System-lane
  lag proves import progress, not that imported pending items or committed hot
  snapshots no longer contain the new wake. Roll back only to that floor or
  newer, or forward-fix. A below-floor rollback requires a separate migration
  and proof covering server rows, imported local pending items, committed
  snapshots, and in-flight producers. Approval-outcome coverage also proves
  bare return links, one parked owner across repeated turns in the same
  approval cycle, exact-cycle causal selection and generation validation instead
  of oldest-owner fallback, retained causal control work across foreground
  preemption, one causal observation read and dispatch allowlist,
  vault-file final-target binding before approval consumption while ordinary
  text delivery retains Linq current-home fallback,
  consumed authorization remaining approved in member-facing presentation while
  replay reads fail closed, and approval-link retry wakes taking precedence over
  a later parked fallback.
- Generated-delivery lifecycle coverage spans the shared exact-ref predicate,
  persisted assistant media schema, hosted side-effect codec, initial and retry
  file readers, runtime-file permission adoption, quiescent residue cleanup,
  encrypted checkpoint planning, and the portable-package boundary. Tests prove
  only `.runtime/operations/assistant/generated-deliveries/<filename>` is
  accepted, runtime parents/files tighten to `0700`/`0600`, ordinary vault refs
  keep their modes, and every other hidden, nested, unsafe, symlink, or special
  ref fails closed. Exact awaiting-approval, pending, sending, retryable, and
  confirmation-pending descriptors retain their bytes; terminal, changed, and
  orphaned direct files are absent from the archive only after the complete flat
  inventory and outbox state are trusted. Untrusted inventory or invalid entries
  retain everything. Active runtime files enter encrypted checkpoints,
  `.runtime/**` stays out of portable ZIPs, and portable-eligible ordinary
  `exports/assistant-deliveries/**` files remain ordinary vault data. Archive
  exclusions stay global rather than granting that generic path ownership.
  Assistant-engine coverage also proves that a later turn cannot replace an
  approved same-target generated vault-file ref or request a second approval
  during the approval-observation gap, while a distinct pre-decision request,
  exact-ref retry, and distinct same-turn send remain available. The
  hosted approval-resume E2E creates and requests the runtime file in one provider
  turn, checkpoints it, destroys the container, approves, restores, and proves
  one attachment delivery with no duplicate or mailbox lag. The phase-one
  reader-compatible release remains the rollback floor after producer activation.

Authenticated Linq group speaker-label coverage is split across the existing
owners. Hosted-execution parser tests lock the additive provenance enum, legacy
profile default, explicit non-overlapping name-miss evidence, exact response
keys, and rejection of private participant ids.
Hosted Web tests prove exact current-membership/profile candidates, pre-group
and unmatched canonical-phone fallback, ambiguous/suspended-member omission,
pending-profile-snapshot recovery, profile-over-contact precedence, fail-soft
advisory outcomes, one set-based profile/contact lookup, and operation-local
overflow beyond the 16-phone contact bound. Assistant-runtime tests prove the operation-local
reader memo, bounded private file-backed profile/contact-positive and
valid-negative cache, operation-only policy omissions, reuse across fresh
module instances, exact runtime and
route scope isolation, the 14-day positive and six-hour true-miss boundaries,
non-sliding FIFO eviction, failure-only operation suppression,
corruption recovery, opaque keys, private permissions where portable, provenance
preservation, duplicate
rejection, malformed-batch rejection, and mixed batch miss behavior.
Assistant-engine tests prove one four-handle reader call for a 20-message
initial burst, delegation during separate live admissions, direct-Linq
exclusion, Telegram ingress-name preservation, explicit prompt semantics, and
absence of hosted member or participant ids. Cloudflare group-tool-port tests
keep the one-second presentation-only deadline and late-result rejection.

## Current Gaps

- Assistant Ask has focused contract, parser, Web authority/idempotency,
  assistant-tool policy, runtime mailbox routing, detached-process lifecycle,
  and Cloudflare runner-image confinement coverage. Current-sender synthetic
  regressions prove the action accepts only an exact current-turn message ref,
  admits two valid mixed-sender requests independently, and rejects a foreign
  ref; an earlier native reply still fails exact-source admission; exact flat
  group and private commands are admitted; native replies, conflicting audience
  wording, unsupported subject-led or unseparated private directives, and
  unclear or context-dependent text are rejected before enqueue; a missing direct route
  prevents private admission; and a route
  lost after admission produces one non-disclosing group terminal rather than
  leaking or silently consuming work. Replay/restart and concurrent
  admission/completion proofs assert one canonical request per source and
  exactly one authorized terminal experience, including private exact-text
  delivery and no cross-audience completion. Focused tests prove an
  `operator_task` runs one direct `executeOperatorDiagnostic` turn with the
  operator profile and exact workspace/session roots, while group/member asks
  retain their existing profile and reviewer behavior. The real-Codex journey
  correlates synthetic `.runtime` and session evidence and proves the child
  neither loads target-local project configuration nor changes either root. The
  signed group-runtime control route still completes privately without a
  delivery handoff. The opt-in PostgreSQL cases run the same transaction and
  lock owners against a real database. The production-like Linux proof must
  still show committed group reads succeed while writes, `.runtime/**`,
  `.codex/**`, environment files, other roots, inherited shell secrets, and tool
  network are denied, and it must show child failure or cancellation cannot
  interrupt the resident foreground App Server. Routine CI
  uses scripted provider responses; it does not send a real private-to-group
  ask, an accepted-input grant-bound group-to-member ask, one-time
  current-sender self-disclosure, private current-sender continuation, or a
  scheduled same-turn ask/replay through deployed Web, Temporal, Cloudflare, a
  live model provider, and the applicable messaging or no-delivery destination.

- Clinical Records has focused hosted-web proof for the committed Epic
  directory v2 and acquisition policy (including v2-only schema admission, exact
  source hashing, deterministic import, all-24 query activation, unique SMART
  permission aggregation, frozen bounded-window parameters,
  Atlanta/Piedmont search, and public-endpoint rejection),
  SMART scope negotiation and bounded streams, callback redaction, runtime
  write fences, two-page raw Bundle pagination, exact-family cursor pinning,
  401/403 behavior, stale-claim and token-rotation CAS races, preemption,
  outcome replay, and account-deletion coverage. Package tests cover the shared
  runtime contracts, clinical cursor crypto lane, and patient-bound raw-evidence
  admission for newly active resource families. No automated check logs
  into a live Epic tenant or asserts that a provider's production patient data
  is complete. Focused recovery tests prove that the Temporal-owned scheduled
  command's shared mailbox handoff sweep selects at most one pending item per
  user and accepts a Clinical Records candidate only for an exact active
  queued-generation mailbox item ahead of its lane watermark. It stays bounded
  and creates no replacement work.

- Repo-level automation still does not run full end-to-end CLI scenario flows; it typechecks/builds the published shell, now includes inbox service/runtime tests plus parser-worker/runtime tests, and the `test:scenario-integrity` lane still covers fixture/scenario-manifest integrity separately.
- The current fixture/scenario lane still validates manifests and command-surface coverage, not end-to-end package orchestration.
- Hosted Temporal orchestration has shared-contract, route, focused
  web/Cloudflare, and hosted-local integration coverage. Private Murph Cloud
  owns the worker package, Workflow replay and bundle gates, full
  cross-repository matrix, Render Blueprint, and protected deployment. The
  hosted-local E2E
  suite now includes `temporal-orchestration`, which starts managed local
  Temporal, signals through web, queries the workflow, and proves the worker
  reaches Cloudflare ensure-processing. Public `hosted-temporal:guard` prevents
  a worker implementation from returning and retains the Web/Cloudflare
  architecture checks; private CI requires the current `deprecatePatch()`
  marker and verifies the exact production Workflow bundle byte budget and
  source graph.
  Future
  command-ordering edits to `hosted-user-runtime.ts` still require Worker
  Versioning/deployment pinning, `patched()` / `deprecatePatch()`, or a replay
  test against representative captured or synthetic pre-change histories for
  the newly affected path. Routine repo checks still do not validate a live
  Render deploy or a production Temporal Cloud namespace.
- `packages/assistant-runtime/test/hosted-runtime-interrupted-system-recording.integration.test.ts` restores real checkpointed device-sync work into a fresh foreground runtime. It uses the real system-work and assistant-phase owners, synthetic model/transport boundaries, and actual snapshot bytes to prove reply delivery, the handled prefix and the imported sleep event in the published Browser Vault replica, without refetching the provider after cold restore. Its baseline reproduces a false projection failure when a due mailbox wake hands off an owner that still has durable completion effects. Additional cases preserve a real projection failure through its existing 60-second retry across cold restores, prove a second foreground message preempts projection before recording finishes, and keep one browser publication through repeated empty scheduler hints. Fresh conversation input, failed classification, and an incomplete mailbox prefix still interrupt that publication.
- `packages/assistant-runtime/test/hosted-runtime-browser-publication-due-delivery.integration.test.ts` covers queued delivery during Browser Vault checkpoint publication and cold-restored continuation, including exactly one persisted send without a runtime wake notification. Canonical Habitat records and coverage remain covered by contracts, core, query and CLI tests. Retired Environment capture, interview and report suites are removed.
- Hosted-local E2E scenarios launch the real Codex app-server binary by default, pointed at a local deterministic scripted Responses API stub through the test-only `HOSTED_RUNTIME_CODEX_MODEL_PROVIDER_BASE_URL` override with a fake provider key, so default lanes exercise the production app-server protocol (including dynamic-tool `item/tool/call` relay and shell execution of scripted vault-cli calls) with zero provider spend. These scenarios use the configured provider workspace sandbox inside the already-isolated runner container because the Wrangler-managed outer Docker profile cannot host Codex's nested bubblewrap namespace; the dedicated native permission-sandbox gate above remains the production-profile proof. Production turns continue to require the named member-workspace profile. No automated check calls a paid model provider by default. The opt-in `codex-gateway-prefix` hosted-local E2E scenario runs the real Codex app-server against a local Responses API recorder for cache-prefix diagnostics, fingerprints the first cacheable provider prompt prefix across repeated Linq wakes, and fails if those fingerprints diverge; it is excluded from the default `all` scenario set because it can intentionally fail while provider behavior is under investigation. The opt-in `linq-group-ios-app-download` scenario uses an authenticated live provider turn through the canonical hosted Linq group route and asserts the delivered public App Store link, final-line formatting, single-bubble delivery, and personal-setup boundary; it is manual-only so routine verification never spends provider credits. Codex App Server file/PDF inputs are not advertised as natively supported unless the app-server protocol grows a supported file input item.
- `apps/cloudflare/test/codex-openai-egress-conformance.test.ts` binds the
  reviewed OpenAI route dispositions to the exact assistant package, runner
  image, workspace Codex pins, and upstream source-tree identity. The required
  Linux app-verification job resolves the version-derived upstream tag and
  verifies its exact commit, `codex-rs` tree (including provider APIs and Guardian Decisions), and declared source
  paths. Offline tests then treat native scanning as corroboration: they cover
  full plus separated single- and multi-segment provider-relative candidates,
  supplement target-specific linker layout with the source-owned route list,
  and fail on every unclassified candidate; assert allowed, websocket-only,
  and blocked dispositions through the production Worker; and drive a real
  pinned App Server `web.run` turn through synthetic
  `/v1/responses` and `/v1/alpha/search` upstreams. The fixture is review
  evidence only and never generates the production allowlist. Every route
  labeled `real_codex_worker` must be present in the requests observed from that
  binary turn. Linux CI scans the same platform family shipped in the hosted
  runner; local macOS and Windows runs remain useful platform diagnostics.
- Production-path hosted-local waiters are observational: completion, progress,
  and provider-output waits may read status or recorded stub requests and sleep,
  but must not invoke ensure-processing, alarms, activity expiry, or direct
  runtime controls. Full-stack scenario cleanup enforces zero mutating harness
  interventions by default. Tests that deliberately exercise recovery must opt
  into `faultInjection: true` and keep their test-control action explicit.
- Hosted Codex config must keep native Codex skill instructions disabled (`[skills] include_instructions = false` and `[skills.bundled] enabled = false`) unless the hosted prompt-cache invariant is deliberately redesigned. Re-enabling those instructions can embed per-wake runner-local skill paths in provider prompts, making otherwise resumed hosted turns diverge before the cacheable prefix floor. Murph-managed assistant skill assets are different: `packages/assistant-engine/skills/**` ships with the package, the stable prompt references them symbolically through `$MURPH_ASSISTANT_SKILLS_ROOT/<slug>/SKILL.md`, and hosted/local shell env stamps `MURPH_ASSISTANT_SKILLS_ROOT` to the canonical package-owned root for explicit reads. Health Commons generated catalogs are likewise package-owned runner assets: the runner image pins `MURPH_HEALTH_COMMONS_PACKAGE_ROOT` to the installed `@murphai/health-commons` package so bundled shell commands resolve `generated/**` outside the esbuild chunk directory. Keep `packages/assistant-engine/test/assistant-skill-assets.test.ts`, `packages/assistant-runtime/test/hosted-runtime-codex-config.test.ts`, and the Cloudflare runner-bundle probes as the regression guards for this split.
- Routine pull-request tests keep Linq hermetic. The scheduled production canary
  exercises real iMessage delivery against the actual verified deployment and
  requires zero Goals before natural plan acceptance and one active canonical Goal afterward through the canonical replica. Exact-title storage/readback belongs to the separate CLI integration suite.
  `agent-docs/operations/live-provider-canaries.md` owns this protected proof. The opt-in `scripts/linq-typing-repro.ts` live E2E requires
  explicit send confirmation, env-only credentials and direct-chat id, and a
  recipient observation; `--assert-progress-typing-visible` fails unless typing
  is visibly present both before and after the outbound progress-message boundary.
- No automated check sends live operational email; hosted Cloudflare email ingress, signed route authority, and explicitly injected delivery behavior are verified with synthetic fixtures.
- Pull requests are draft-first. The expensive PR workflows are `Cloudflare Runner Permission Sandbox`, `Foreground Reply State Cardinality`, `Murph Host Support`, `Hosted Stripe Billing`, `Repo Hygiene`, and `Web Viewport Overflow`; they admit only non-draft `opened`/`reopened` events or `ready_for_review`, while main proof and required check names remain intact. `PR Evidence` is the only lightweight synchronize owner. Authors mark Draft before pushing and Ready after focused proof and review; no asynchronous controller mutates readiness. A head pushed while Ready requires an explicit Draft/Ready transition before expensive CI can prove it. Skipped work never supplies exact-head success.
- Protected contexts retain their existing owners: `Release checks (ubuntu)`, both platform-specific `CLI host matrix` checks, `Required hosted Stripe billing boundary`, and the trusted controller's `Temporal compatibility` status after Repo Hygiene. Documentation candidates run the same required jobs as code candidates.
- `.github/workflows/native-ios-hosted-e2e.yml` and
  `.github/workflows/native-android-hosted-e2e.yml` are trusted default-branch
  production canary controllers. iOS runs at minute 17 and Android at minute
  47 in five weekly UTC slots (see `agent-docs/operations/live-provider-canaries.md`).
  Neither workflow admits pull-request or deployment-status
  events, and neither publishes a required commit status. Manual recovery
  requires `refs/heads/main` and the exact current `main` SHA at selection time;
  arbitrary and stale branch dispatches fail before protected environment work.
- Each controller validates manual recovery in a read-only selection job and
  executes every admitted scheduled native journey, including unchanged main
  revisions. No prior successful workflow suppresses provider execution.
  Fixed, non-canceling per-platform concurrency prevents overlapping journeys.

- Both production canaries prove the checked-out SHA belongs to current `main`.
  Source refs and exact reviewed SHAs live in
  `.github/native-hosted-e2e-controller.json`, so source rotation advances the
  same protected-main checkpoint. Both controllers select the actual production
  alias SHA and prove its protected-main ancestry and exact deployment. The
  controller revision may be newer than production; the dispatch-time alias must
  still match the selected deployment. Normal promotions during the native journey
  do not invalidate its business assertions: this production health canary does
  not publish per-commit acceptance or claim one unchanged deployment throughout. They dispatch only `production_canary` with
  `non_destructive_existing_identity` and receive no database, Privy, Junction,
  candidate-deployment, or reset authority.
- The iOS public-to-private contract remains v3 and binds the immutable private
  tag, exact private run, Web SHA, and production origin. The Android v1
  contract additionally binds its exact Android SHA, immutable lightweight
  tag, and short dispatch lease. Receipted and uncertain private dispatches
  retain bounded cancellation/execution fencing and privacy-safe output.
- The public iOS contract is v3: `contract_version`, `correlation_id`,
  `identity_lifecycle`, `mode`, `web_base_url`, `web_sha`. It always sends
  `production_canary` plus `non_destructive_existing_identity`. The GitHub App
  dispatches only the policy's externally protected immutable lightweight tag,
  requires that tag to resolve to the policy's reviewed iOS SHA, accepts the
  exact returned `workflow_run_id`, and requires its `head_sha` to equal that
  pinned commit. Public orchestration never reads private jobs, logs, or
  artifacts.
- The protected iOS controller reuses `native-ios-hosted-e2e`. It reads the
  environment variables `NATIVE_IOS_E2E_GITHUB_APP_ID` and
  `NATIVE_IOS_E2E_IOS_REPOSITORY_NAME`, plus the secret
  `NATIVE_IOS_E2E_VERCEL_TOKEN`. GitHub App signing uses the committed
  `native-ios-e2e-app` KMS version and GitHub OIDC;
  `agent-docs/operations/github-app-kms.md` owns provisioning and revocation.
  Repository variables retain `HOSTED_WEB_PRODUCTION_BASE_URL`,
  `HOSTED_WEB_VERCEL_PROJECT_ID`, and `HOSTED_WEB_VERCEL_TEAM_ID`; the repository
  owner comes from the trusted GitHub context and the private workflow filename
  is fixed in reviewed code. Source pins are committed policy. Other legacy
  secrets in that environment are not referenced or passed to controller
  processes, and the controller owns no destructive reset authority.
- Auth, OTP, legal/HealthKit consent, provider-token, and native-run stages may emit only privacy-safe structured stage names/statuses. Do not upload screenshots, video, raw xcresult bundles, traces, response bodies, or log tails. The production-canary controllers prove the current production alias without passing a Vercel protection secret to the private dispatch. They publish no commit status and are not protected-branch requirements.
- The ordinary device-connect smoke remains hermetic. The protected live Garmin
  canary now dispatches to the private hosted-runtime executor and requires a
  fresh, digest-bound completed job after connection, a data outcome, and cleanup.
  Nonempty provider data must match canonical query output; a successful empty
  provider read emits `no_provider_data` and explicitly does not prove ingestion.
  Connection-only local mode remains available; it cannot emit the data receipt. The public
  workflow holds no provider credentials or private source. See
  `agent-docs/operations/live-provider-canaries.md` for provisioning and rollout.

- Meal-photo capture is covered by hosted-web automatic enrollment/upload, schema-v2 authority ordering and tombstone cases, lost-response prepared-state denial, exact bodyless activation and replay, activation/deletion ordering, real-PostgreSQL direct-access, consent, scoped-deletion, sponsored-member, and sponsoring-group ordering, schema-v1 compatibility and revocation-generation proof, strict request bounds, manual UUID normalization and member-bound capture identity, manual Privy/access/consent final rechecks, shared staging and ambiguous-cleanup behavior, static migration shape, and an opt-in local-PostgreSQL test that executes the exact expand/contract files with a legacy-window write and validated row constraints; companion bearer-consent status/acceptance, verified-email route fallback and current-recipient resolution, accepted-capture member-wide engagement, and model-gate-with-system-lag tests; hosted-execution wake/route parsing tests; Cloudflare private-object, processing-mode, and signed control-proxy tests; Temporal blocked-system and foreground-fairness tests; assistant-runtime system-only cron projection/post-checkpoint cleanup, canonical import/idempotency/automation-postcondition, and fail-closed email-authority tests; managed-automation tests; oldest-first closeout-work CLI tests; and canonical meal photo-retirement tests. Routine CI does not grant real iPhone Photos permission or upload to the production R2 bucket, so deployed product proof still requires an explicit signed physical-iPhone capture and manual selection.
- The opt-in focused real-Codex closeout journey proves historical-only work
  completes canonical enrichment/read-back/photo cleanup, then returns `skip`
  without Goal, totals, card, or meal-add work.
- Cloudflare storage coverage locks one canonical `BUNDLES` binding and presign
  target, direct-upload drain fencing, canonical-only restore and account
  deletion, and deploy preflight rejection unless canonical buckets are ENAM
  Standard. Routine checks do not prove a live
  100-percent Worker rollout or fresh production bucket inventory; deployment
  smoke and operator checks own that proof.
- No routine repo verification command validates a real Cloudflare Worker deploy or a real Cloudflare-managed native-container rollout. `apps/cloudflare` tests now cover the in-repo worker, direct Durable Object RPC and alarms in the Workers runtime, the Durable Object/container boundary, configurable container idle-timeout wiring, container activity-expiry cleanup behavior, runtime-owned hard-floor/shutdown checkpointing plus invocation-local pre-floor assistant wake service, selective artifact materialization plus preserved-artifact snapshot behavior, keyring-aware hosted ciphertext reads by stored `keyId`, bundle/artifact cleanup on successful transitions, and Node container-image seams. The repo also ships `pnpm --dir apps/cloudflare test:e2e:runner-python:local` as a targeted final-image Python PATH E2E: it assembles a fresh runner bundle, prepares the cached native base image, builds the same `linux/amd64` app-layer Dockerfile used by the Cloudflare container, starts the image with its normal entrypoint, waits for `/health`, and checks as the non-root `runner` user from immutable `/app` with the baked runner PATH to prove `python` and `python3` resolve to Python 3. `pnpm --dir apps/cloudflare runner:docker:smoke` remains the broader local final-image smoke: it overlays smoke entrypoints into a derived bundle, restores a real fixture vault into an isolated smoke workspace inside the container, exercises `vault-cli` through Codex App Server `command/exec` for default vault reads, populated canonical-memory reads from the restored vault cwd with private hosted-workspace permissions, explicit raw `--vault`, measurement and scheduled-measurement writes, representative list commands, and hidden-vault schema/LLM metadata, exercises the shared `@murphai/parsers` attachment pipeline, and records metadata-only CLI proof counts plus the selected provider ids so the proof explicitly covers the shipped `vault-cli` binary plus native `python` / `python3`, `pdftotext`, and ffmpeg-backed audio normalization/preparation behavior under the hosted runner's rebound `HOME` / `VAULT` model; hosted transcription itself is Worker-mediated Workers AI and is covered by `apps/cloudflare/test/runner-egress-intercept.test.ts`, the parsers remote-transcription provider tests, and the `linq-webhook` hosted-local E2E CI gate (fake `AI` binding, real egress route) instead of an in-image speech model. The runner bundle packer uses runner-specific tarballs for the CLI shell and Health Commons so E2E and deploy bundles keep the same CLI/runtime/catalog surfaces without the public npm package's nested bundled workspace payload or web-only Health Commons artifacts. Private Murph Cloud's `Deploy Cloudflare Hosted Execution` workflow runs protected-main-only Cloudflare deploy jobs on GitHub-hosted Ubuntu: hosted-local E2E gates start loopback Postgres containers, install Temporal CLI, run `codex-gateway-prefix` and `linq-delivery` with `MURPH_HOSTED_LOCAL_E2E_FAST_GATE=1`, and run all three declared `linq-scheduled-reminder --process-shard i/3` journeys with the full 90-second minimum reminder lead and 10-second idle checkpoint. The reminder inventory separates image/checkpoint/usage proof, foreground overlap, and native nutrition-card delivery; its first process also retains the timing-helper assertions. Private deploy policy must enable the three-leg matrix only after this public process inventory lands. Normal Worker deploy runs add a runner smoke gate that prepares the runner bundle/base image before running the focused Cloudflare verify lane plus `runner:docker:smoke:prepared-base` from the same commit. Its explicit immediate option remains the break-glass path that skips those E2E/smoke gates while still requiring the protected-main hosted Codex auth guard. The deploy job attaches the production environment, verifies the protected-main checkout, assembles the runner bundle and native base image without step-scoped production secrets, renders deploy config and Worker secrets, dry-runs the generated Wrangler deploy bundle, executes a direct `wrangler deploy`, reads `wrangler deployments status --json` for the smoke version and final traffic summary, validates the required GitHub environment wiring up front including `CF_PUBLIC_BASE_URL` for smoke runs, declares the required hosted runtime secrets through generated Wrangler config, and pairs the deploy docs with a checked-in transient R2 lifecycle config/helper. Gradual deploys run deployed managed-container runner-bundle and assistant CLI surface smoke with a longer retry window so Cloudflare has time to surface the new container application version; `container_rollout=immediate` adds the stricter direct-R2 managed-container smoke, and the `live_model_turn` workflow input (default on) adds a serving Luna turn; production image replacement requires same-day live proof for every selectable model on standard and Priority and both scheduled GPT-6.1 models on Flex. An unchanged request contract with a valid protected proof still requires a real web- and image-enabled Luna turn in the isolated candidate. Standard turns include a synthetic image. These requests run only during protected production deployment. Hosted prompt-cache prefix drift, core Linq delivery regressions, scheduled Linq reminder regressions, runner-image regressions, missing deployed assistant CLI hot-path schemas, or invalid generated deploy bundles therefore block private-workflow deploys before or immediately after the real deploy step; the immediate path keeps the deploy job's own build validation, deploy, and strict managed-container smoke checks. Live deployment still depends on operator-supplied Cloudflare credentials, GitHub environment wiring, first-time container provisioning in Cloudflare, and an operator applying the bucket lifecycle rules to the real R2 buckets.
- The private protected-main Cloudflare workflow's reusable `preview` option is covered
  by deploy-automation and preflight tests rather than a routine live deploy.
  The tests lock the single workflow/config owner, selected-context Vercel OIDC
  derivation, production-only paid live-model smoke, preview crypto/OIDC
  matching, staging-scoped Worker/R2 names, distinct staging Worker/Web origins,
  and staging device-callback HTTPS/DNS rejection before mutation. The live
  preview deployment still depends on an isolated Vercel preview
  data/crypto/control plane plus environment-scoped Cloudflare credentials and
  R2 resources.
- npm publication is retired. All workspace packages are private. Hosted runner assembly retains runtime file lists, a CLI workspace dependency closure derived from its manifest, and artifact secret checks. Required Host Support check names and coverage matrices remain unchanged.

## Temporal integration compiler cache

The harness suite and CLI tests prove that the explicit `--process-shard i/n`
invocations partition the original foreground Vitest commands exactly once,
reject invalid or stale inventories before setup, and preserve the default
complete run. Private CI requires both foreground process results.

`MURPH_HOSTED_WEB_WEBPACK_CACHE=1` retains Next's compiler-owned cache for CI
jobs that persist it. Public CI keeps the default disabled policy because the
cached build exhausted its fixed compiler heap. Existing
Web config and production-build-runner tests cover opt-in/default behavior,
route type generation, and the independently earned TypeScript gate. Private
integration restores compiler inputs while retaining full builds, exact-source
handoffs, and every hosted E2E assertion.

## Update Rule

When real source code, CI, or deployment automation is added, update this file and `agent-docs/operations/verification-and-runtime.md` in the same change.

## Hosted consent persistence

`legal-consent-postgres.test.ts` runs in the existing host-support Web test shards
when `MURPH_CONSENT_TEST_DB_URL` points to their separate `murph_consent_test`
database. The shard prepares the current Prisma schema with `prisma db push`;
supplement search retains its own database and transactional fixtures. This
proves decline uniqueness under real PostgreSQL contention, immutable retry audit
values, accepted-scope exclusion, event/grant coherence, sequential withdrawal
replay, and rollback after real event and grant writes. The broader
`MURPH_TEST_POSTGRES_CONCURRENCY` suites run in the separate required
PostgreSQL shards described above.

`hosted-consent-cleanup-redrive-postgres.test.ts` uses that loopback-only gate
to prove recovery after committed withdrawal, each residue predicate, unchanged
granted/regranted/recent consent, a regrant after selection, per-account retry
spacing despite a sibling's pre-write failure, Junction provider-config cleanup,
stable clinical disconnect fences, retained credentials on disconnected rows,
and interrupted disconnect recovery through the real owners.

For local proof, prepare an isolated loopback `murph_dev_<slug>` database with the
same schema command, then run
`MURPH_CONSENT_TEST_DB_URL="$LOCAL_POSTGRES_URL" pnpm --dir apps/web test:prepared test/legal-consent-postgres.test.ts`.

## Hosted Stripe Billing Lanes

`.github/workflows/hosted-stripe-billing.yml` separates proof from authority:

- `Hermetic hosted billing proof` runs on every admitted pull request, including forks. It exercises Starter-to-paid Checkout, live-config partition and listener-child credential tests, browser/cleanup pure support tests, and workflow guard mutations without a Stripe secret or network call to Stripe. It also installs Chromium and runs `MURPH_E2E_BILLING_BROWSER_SMOKE=1 pnpm exec vitest run --config apps/web/vitest.workspace.ts --no-coverage apps/web/test/hosted-billing-browser-hydration.test.ts`: actual React hydration retains or replaces the server-rendered Family control, and the shared driver must resolve the current node and click exactly once. A control that never hydrates must time out without a click.
- `Live hosted-local Stripe browser matrix` runs twice weekly on protected `main`, uses the protected `hosted-stripe-billing-sandbox` GitHub Environment, and is serialized with `cancel-in-progress: false`. Pull-request code never enters a secret-bearing job, and this workflow must never be converted to `pull_request_target`.
- The always-present `Required hosted Stripe billing boundary` requires hermetic success for admitted PRs and `main` pushes, with the live job skipped. Scheduled runs require both hermetic and live success. The dedicated secret, sandbox account, price IDs, public Privy app id, and active default Portal configuration with plan updates and immediate invoicing stay outside the repository. The browser remains the authoritative proof that Stripe exposes both dedicated individual products.
- Failure upload is limited to `apps/web/playwright-report/hosted-stripe-billing/redacted.json`, containing only the opaque run id and step/surface/status records. Checkout/Portal URLs, object IDs, provider payloads, browser screenshots, traces, and full reports are not artifacts. Cleanup is always attempted and independently recoverable with the same opaque run id.

The five browser cases cover Starter activation followed by paid Pulse Checkout,
paid Pulse to Edge, Edge to Pulse at renewal, Family Checkout plus invite
activation, and paid individual-to-Family conversion in place. The browser first asserts current Edge plus pending Pulse. The same owned
Stripe test clock then advances through renewal and invoice collection; the
journey requires a different paid subscription-cycle invoice, reconciled Pulse
period and cleared schedule, and successful production usage admission at the
actual Stripe frozen time. No global application clock is replaced. Mutable run-owned
Sessions, Schedules, Subscriptions, Customers, and PaymentMethods are cleaned
up, while Stripe's immutable paid invoices, events, and terminal records remain
as bounded provider audit history.

The official Checkout fixture helper drains both CLI streams and retains at most
8 KiB per stream in memory. Sanitized failures expose only a fixed fixture step,
HTTP rejection status (300–599), process category, bounded exit code, capture
state, and closed allowlists for provider error type/code and fixture parameter.
Structured categories come only from a complete, untruncated, anchored JSON error
body; malformed, unsupported, partial, and truncated evidence stays unknown.
Messages, URLs, identifiers, nested provider objects, and unrecognized values are
never copied into the failure. Partial or truncated progress remains unknown;
`response=not_observed` does not prove that no response arrived.
`hosted-billing-live-support.test.ts`
exercises the sandbox, child-process boundary, and sanitizer with synthetic
streams and fake timers; no raw CLI output becomes an error or artifact.

## Verification selection integrity

`workspace-verify.test.ts` composes the real diff classifier and shell dispatcher.
An explicit CLI artifact requirement survives the internal fast path; root package,
TypeScript and Vitest configuration selects workspace proof, and smoke fixtures
select the existing fixture owner. Local acceptance includes repository-tool tests
once. `node-test-inventory.test.ts` checks Node test ownership against executable
package/workflow commands; Repo Hygiene owns the canary, review-base-fetch and
container-resource-probe regressions.

Hosted process filters use installed Vitest collection with the scenario's execution
environment before test hooks can start the stack. A filtered process must select
runnable tests. Multiple declared processes must cover the complete runnable file
inventory exactly once; a selected shard still checks the complete partition.
The real-collection regression covers dynamic titles, intentional skips, empty
selection, overlap and omissions without starting a stack.

`stale-deferred-replay` registers the existing cold stale-invocation recovery
fixture and is required independently of warm restart by the cross-repository
coverage guard. Murph Cloud's delivery/restart lane owns its automatic execution;
its manifest companion must land before this public requirement.

## Hosted-local activity expiry targeting

The activity-expiry test control reads the selected runner from the Postgres owner's
active attempt or retained target, then uses the existing namespace router.
`apps/cloudflare/test/index.test.ts` covers primary, next-bank, and legacy
routing and target projection. The retryable-outbox restart
E2E retains its canonical checkpoint, real destruction, and exact-send checks.

Memory profile selection and automatic maintenance proof:
`assistant-current-state.test.ts` covers older durable preferences, complete long
corrections, UTF-8 bounds, reserved and shared spare space, and omitted-correction ordering.
`managed-automations.test.ts` proves legacy active seed refresh, paused retention,
and idempotent reconciliation. `assistant-notification-turn-runtime.test.ts`
covers empty conversation admission with missing, populated, and malformed
memory. `maintenance-evidence.test.ts` distinguishes empty evidence from failed
collection. The focused real-Codex `memory profile improvement e2e` journey uses
production maintenance instructions and tools, verifies canonical compaction,
user corrections with exceptions, explicit withdrawal, assistant-only revocation
rejection, dated-context retention, procedural learning, replay stability, and a
fresh personalized reply.
The opt-in scripted `memory profile complete provider input` capture measures
complete private/group requests without a live provider.

Device transport coverage is Junction-only. `packages/device-syncd/test/provider-api-error.test.ts` owns the shared diagnostic formatter; importer suites retain WHOOP/Oura/Strava source payloads and historical reads. Hosted runtime foreground ingestion uses a Junction source-authority fixture.

Scout retirement is covered by `managed-automations-core.test.ts`, `managed-automations.test.ts`, `assistant-cron-runtime.test.ts` and `assistant-outbox-runtime.test.ts`. The focused live journey `preserves provider-labelled sleep reads after scout retirement` uses the production prompt and one real CLI read. Historical provider labels remain query inputs after direct transport removal.

## Exact audience game chat proof

PR 5 extends `game-groups-postgres.test.ts` with existing-room discovery, multiple
games, explicit composer replay, inbound association under readable key rotation,
no retarget/bootstrap, legal/profile refusal, duplicate names and shared recap
report/block suppression. Use the isolated migrated `murph_test_*` database lane
above and remove it afterward. Keep pair access/setup/service/progress/bootstrap
recovery suites green. Membership tests cover 2/3/10-person exact, extra, missing,
ambiguous and incomplete provider handles. Engagement-route tests prove stale
roster, departure and block rejection at final egress.

Group Prove it/Talk proof extends the same group PostgreSQL fixtures with
independent budgets, competing cases, exact note identities, nine invitation-seat
quotas, deletion/acceptance serialization and stale publication/final claim.
Keep pair Talk, API, service, account-deletion and unknown-template suites green.
The known-template old Web reader test demonstrates why group admission stays
off until all Web readers understand compound Talk references. Run each new live
journey individually: `group Prove it opens one named factual case without a group verdict`,
`group Prove it accused concedes only their own day`,
`group Prove it refuses another player conceding for the accused`,
`group Talk relays a waiting invitee note without accepting`, and
`group Talk relays an invitee note into an already live game`.

Run hosted-execution game-tools-compatibility/game-chat-notifications tests,
assistant-engine assistant-game-tools/game-chat-bootstrap tests, Cloudflare
group-tool-port tests, and the focused live journey named in the engine README.
Run Linq thread-route/webhook/graph-boundary suites when inbound preparation or
association changes. The frozen old consumer compatibility test uses the PR 4
base contract and proves both deploy-skew directions; run it locally with
`MURPH_VERIFY_GAME_SKEW=1` (shallow routine CI skips historical objects). Runner changes require
production bundle assembly (local absolute caps) and exact-base Linux CI growth
proof before merge. Local-only parent review cannot supply exact-head CI evidence.

PR 5 parent-review regressions run the real Linq webhook and engagement route for
unresolved composer audiences, best-effort association, current keyed rosters,
rotation, outside seats and restrictions. `game-groups-postgres.test.ts` covers
late verified-address acceptance and seated-only shared projections. The opt-in
`MURPH_MEASURE_GAME_INPUT=1` assistant `assistant-game-input-measurement.test.ts`
captures complete first provider input for identical direct/group fixtures and
the complete group request after `read_game` against `MURPH_GAME_INPUT_BASE`;
it reports exact bytes/percentages and explicitly records an unavailable target
tokenizer instead of estimating tokens.

`game-group-missed-check-in-postgres.test.ts` uses the same isolated migrated
loopback database lane. It proves the twenty-game bound, room keyset pages,
Tokyo/Los Angeles mixed-room horizons, shared pair/group locks, immutable quiet
and rewritten receipt claims, encrypted mailbox/receipt rollback and pointer
recovery, mutation/publication/dispatch races, historical versus new departures,
delivery that survives new room conversation, and exact final audience authority.
`game-missed-check-in.test.ts` owns canonical schedule/join/grace/DST boundaries.
Hosted-execution's `game-group-missed.test.ts` and Web's delivery-authority suite
materialize pinned historical readers to exercise both skew directions; the
engine lore/notification tests and runtime recap-notification suite prove strict
scope, writable missed lore, unchanged read-only recap lore and text-only output.
Run each `group hosting parity:` missed-day live journey individually with
`pnpm test:assistant:live -- --test "<unique name>"` and inspect its actual reply;
blocked provider runs are Hold evidence, not successful silence.

## Focused prerequisite and isolation rules

Before focused Codex upgrade tests that invoke the workspace CLI, run
`pnpm build:test-runtime:prepared`. The pinned npm Codex supports both auth
lanes: provider fixtures use an isolated home for canonical release evidence;
subscription runs retain ambient configuration and provide developer-local
evidence. Pass `--codex-command` when verifying a particular native artifact.
Generate public-reference inputs with
`pnpm health-commons:generate` before measuring a natural goal journey.
Production capability comparisons also require
`node scripts/assemble-assistant-cli-surface.mjs`.

Use a loopback database named `murph_test` or `murph_test_<slug>` for focused
PostgreSQL proof. Prepare it with `pnpm --dir apps/web prisma:migrate:deploy`,
not `db push`, when checking migration-owned constraints. Run files sharing that
database with `--maxWorkers=1`; runtime-cutover singleton tests cannot overlap
other files. The canonical PostgreSQL runner already enforces this serial lane.

### Pair show real-provider proof

Use an isolated migrated loopback `murph_test_*` database and an approved local
OpenAI image test credential. In one terminal start the synthetic canonical Web
bridge (it creates only synthetic games and local encrypted media):

```sh
DATABASE_URL="$LOCAL_POSTGRES_URL" MURPH_TEST_POSTGRES_CONCURRENCY=1 MURPH_RECAP_LIVE_BRIDGE=1 pnpm exec vitest run --config apps/web/vitest.config.ts apps/web/test/game-service-postgres.test.ts -t 'serves synthetic recap publication'
```

In another terminal run the one journey twice through the sanctioned live lane:

```sh
pnpm test:assistant:live -- --test 'pair recap show real providers canonical publication'
```

The local subscription runs Sol; the image tool uses the local test key. Song is
optional. Each run must accept a show through Web with a real image, one queued
line/link, and no chat media. Presentation and proof JSON go under ignored
`audit-packages/recap-show-simplify/run-*/`. When the two runs finish, close the
bridge so its test cleanup executes:

```sh
node --input-type=module -e 'import {readFile} from "node:fs/promises"; const {url}=JSON.parse(await readFile("audit-packages/recap-show-simplify/bridge.json","utf8")); await fetch(url+"/finish",{method:"POST",body:"{}"});'
```

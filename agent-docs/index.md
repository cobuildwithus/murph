# Murph Agent Docs Index

One row per live owner doc. `AGENTS.md` routes tasks; read the owner, not this
table, for the contract. Completed plans live in git history, not here.

## Root and Contracts

| Path | Purpose | Last verified |
| --- | --- | --- |
| `README.md` | Repo overview, install, runtime tiers and verification entrypoints. | 2026-05-02 |
| `ARCHITECTURE.md` | Runtime owners, boundaries and data flow for every app, service and package. | 2026-12-01 |
| `agent-docs/ARCHITECTURE_GUIDANCE.md` | Architecture planning guidance. | 2026-08-24 |
| `PRODUCT.md` | Strategic design context: users, brand, anti-references, principles. | 2026-04-24 |
| `DESIGN.md` | Visual design system. | 2026-12-04 |
| `docs/architecture.md` | Concise architecture summary and package-boundary baseline. | 2026-05-13 |
| `docs/contracts/` | Frozen vault layout, schema, command and invariant contracts. | 2026-07-20 |
| `docs/contracts/06-hosted-workspace-file-count.md` | Hosted workspace checkpoint/restore and receipt media recovery. | 2026-09-10 |
| `docs/device-sync-hosted-control-plane.md` | Hosted device control plane, polling and webhook windows, companion ingestion. | 2026-12-01 |
| `docs/device-provider-contribution-kit.md` | Junction transport and source-normalization contribution boundaries. | 2026-05-13 |
| `docs/device-provider-compatibility-matrix.md` | Provider planning matrix and evidence expectations. | 2026-07-14 |
| `docs/hosted-auth-migration.md` | Privy removal stages, passkey and recovery sign-in, vendor retirement. | 2026-11-16 |
| `docs/hosted-contact-privacy-rotation.md` | Blind-index keyring and per-epoch group evidence deletion. | 2026-11-15 |
| `docs/hosted-linq-db-home-lines-migration.md` | Database-backed Linq home-line assignment and recovery. | 2026-09-11 |
| `docs/hosted-account-data-deletion-export.md` | Account export and deletion, store coverage and the retention exception. | 2026-12-03 |
| `docs/hosted-runtime-log-database.md` | Runtime log database: what is recorded, diagnostics and retention. | 2026-12-01 |
| `docs/legal-consent-implementation.md` | Legal consent registry, storage, routes and gates. | 2026-05-13 |
| `docs/incident-response.md` | incident.io runbook for production incidents and public status. | 2026-08-05 |
| `docs/health-data-incident-runbook.md` | Suspected health-data incidents, consent bypasses and vendor incidents. | 2026-08-05 |
| `docs/templates/README.md` | Device-provider template entry points. | 2026-04-03 |

## Product

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/strategy.md` | Current product strategy. | 2026-07-15 |
| `agent-docs/PRODUCT_SENSE.md` | Product posture, core loops and channel-native presentation. | 2026-12-04 |
| `agent-docs/PRODUCT_CONSTITUTION.md` | Product constitution and tradeoff rules. | 2026-07-15 |
| `agent-docs/FRONTEND.md` | `apps/web` stack, UX rules and private media publication. | 2026-12-04 |
| `agent-docs/product-marketing-context.md` | Product and marketing decisions; account-only Web scope. | 2026-07-15 |
| `agent-docs/user-interviews.md` | User research method. | 2026-07-12 |

## Security, Reliability and Compliance

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/SECURITY.md` | Security constraints, secrets, auth, keyrings, moderation and escalation. | 2026-12-03 |
| `agent-docs/RELIABILITY.md` | Retries, queues, ordering, idempotency and failure recovery. | 2026-12-01 |
| `agent-docs/compliance/README.md` | Compliance pack, launch minimums and health-data obligations. | 2026-04-29 |
| `agent-docs/compliance/2026-07-23-connected-source-launch-gate.md` | Connected-source launch status and provider controls. | 2026-07-23 |
| `agent-docs/compliance/ftc-hbnr-incident-plan.md` | FTC HBNR breach and disclosure playbook. | 2026-04-29 |
| `agent-docs/compliance/ftc-hbnr-notice-templates.md` | Counsel-reviewed incident notice templates. | 2026-04-29 |
| `agent-docs/compliance/vendor-health-data-addendum.md` | Vendor health-data clauses and procurement checklist. | 2026-04-29 |
| `agent-docs/compliance/health-data-tracking-and-ads-rule.md` | Analytics, pixel and attribution rule on health-data surfaces. | 2026-04-29 |

## Product Specs

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/product-specs/index.md` | Product-spec inventory. | 2026-11-25 |
| `agent-docs/product-specs/repo.md` | Repository posture and success criteria. | 2026-04-06 |
| `agent-docs/product-specs/murph-onboarding.md` | New-member onboarding. | 2026-09-24 |
| `agent-docs/product-specs/health-wins.md` | Private check-ins, Health wins, posts, consent and feed. | 2026-11-28 |
| `agent-docs/product-specs/weekly-game.md` | Weekly game: invites, posting, day close, stakes and recap. | 2026-12-02 |
| `agent-docs/product-specs/ios-game.md` | iOS game API: Prove it, Talk, missed days and corrections. | 2026-11-14 |
| `agent-docs/product-specs/ios-meals.md` | iOS Meals API contract. | 2026-11-16 |
| `agent-docs/product-specs/journal.md` | Native timeline, companion API and morning reminders. | 2026-11-26 |
| `agent-docs/product-specs/clinical-records-intake.md` | Clinical Records discovery, Epic/SMART connections, import, enrichment and privacy. | 2026-12-02 |
| `agent-docs/product-specs/sleep-summary-card.md` | Private nightly sleep summaries and wake-date selection. | 2026-11-03 |
| `agent-docs/product-specs/nutrition-totals-card.md` | Logged-so-far nutrition cards. | 2026-09-11 |
| `agent-docs/product-specs/imessage-workout-tracking.md` | iMessage workout tracking and editor attachment. | 2026-09-08 |
| `agent-docs/product-specs/captures.md` | Capture behavior. | 2026-08-10 |
| `agent-docs/product-specs/physical-notes.md` | Physical notes. | 2026-08-21 |
| `agent-docs/product-specs/habitat.md` | Habitat context. | 2026-10-19 |
| `agent-docs/product-specs/health-commons.md` | Health Commons behavior. | 2026-10-19 |
| `agent-docs/product-specs/labs-discovery.md` | Conversational Labs discovery. | 2026-07-16 |
| `agent-docs/product-specs/query-metric-universality.md` | Every metric-bearing event yields a query metric point. | 2026-07-22 |
| `agent-docs/product-specs/experiment-onboarding.md` | Experiment onboarding. | 2026-10-19 |
| `agent-docs/product-specs/experiment-adherence-confidence.md` | Experiment adherence, confidence and corrections. | 2026-07-16 |
| `agent-docs/product-specs/experiment-outcome-selection.md` | Experiment outcome selection and evidence. | 2026-07-16 |
| `agent-docs/product-specs/companion-app.md` | Companion app plan. | 2026-08-13 |
| `agent-docs/product-specs/companion-app-mvp.md` | Companion app build and auth-recovery telemetry. | 2026-09-05 |
| `agent-docs/product-specs/ios-address-book-advisory-names.md` | Companion and group address-book privacy. | 2026-08-28 |
| `agent-docs/product-specs/murph-contact-card-picker.md` | Post-signup add-Murph-to-contacts step. | 2026-07-22 |
| `agent-docs/product-specs/murph-personas.md` | Assistant style defaults and retired personas. | 2026-10-19 |
| `agent-docs/product-specs/murph-tone-and-voice.md` | Speaking-style preferences and voice language. | 2026-09-29 |
| `agent-docs/product-specs/shared-message-targeting.md` | Accepted-message references, native replies and reactions. | 2026-07-16 |
| `agent-docs/product-specs/group-chat-social-dynamics.md` | Group conversation behavior. | 2026-09-17 |
| `agent-docs/product-specs/group-managed-automations.md` | Managed group automation isolation and retirement. | 2026-12-01 |
| `agent-docs/product-specs/group-health-newsletter.md` | Group newsletter. | 2026-08-22 |
| `agent-docs/product-specs/group-challenge-formats-and-scorecards.md` | Challenge formats and scorecard arithmetic. | 2026-07-29 |
| `agent-docs/product-specs/group-challenge-data-diagnostics.md` | Group diagnostics, metric permissions and retention. | 2026-11-18 |
| `agent-docs/product-specs/challenge-standings-card.md` | Challenge standings card. | 2026-08-11 |
| `agent-docs/product-specs/personal-group-awareness.md` | Personal Murph read access to group memberships. | 2026-08-29 |
| `agent-docs/product-specs/private-group-consultation.md` | Private group consultation. | 2026-08-28 |
| `agent-docs/product-specs/consented-group-disclosure.md` | Consented group disclosure. | 2026-08-26 |
| `agent-docs/product-specs/hosted-group-join-confirmation.md` | Group join confirmation. | 2026-07-23 |
| `agent-docs/product-specs/starter-usage.md` | Starter usage credit ledger and access. | 2026-09-11 |
| `agent-docs/product-specs/hosted-plan-usage.md` | Hosted plan usage. | 2026-08-18 |
| `agent-docs/product-specs/hosted-plan-downgrades.md` | Period-end plan switches and cancellation recovery. | 2026-11-25 |
| `agent-docs/product-specs/hosted-group-member-plan.md` | Core subscription for hosted-group members. | 2026-08-25 |
| `agent-docs/product-specs/hosted-family-plan.md` | Family plan billing. | 2026-08-10 |
| `agent-docs/product-specs/hosted-usage-topups.md` | Usage top-ups and historical purchase terms. | 2026-09-22 |
| `agent-docs/product-specs/hosted-usage-referrals.md` | Usage referrals. | 2026-08-10 |
| `agent-docs/product-specs/hosted-support-escalation.md` | Support escalation. | 2026-08-05 |

## Operations

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/operations/agent-workflow-routing.md` | Task scope, authority, member outreach, checkouts and commits. | 2026-11-14 |
| `agent-docs/operations/verification-and-runtime.md` | Which checks to run, where, and what they mean. | 2026-11-27 |
| `agent-docs/operations/completion-workflow.md` | Finishing: evidence, review, PR, changelog and ReviewGPT eligibility. | 2026-11-14 |
| `agent-docs/operations/pr-reviewgpt-loop.md` | Running and resolving a ReviewGPT round. | 2026-11-14 |
| `agent-docs/operations/product-ux.md` | Product UX workflow. | 2026-08-31 |
| `agent-docs/operations/imessage-deliverability.md` | Phone-number messaging policy. | 2026-11-26 |
| `agent-docs/operations/hosted-local-worktree-dev.md` | Local hosted runtime in secondary worktrees. | 2026-09-28 |
| `agent-docs/operations/local-storage-lifecycle.md` | Local rebuildable-storage lifecycle. | 2026-09-11 |
| `agent-docs/operations/typescript-verification-performance.md` | TypeScript check routing, caches and benchmarks. | 2026-10-20 |
| `agent-docs/operations/live-provider-canaries.md` | Native, Linq, Stripe and Garmin provider canaries. | 2026-10-20 |
| `agent-docs/operations/native-android-hosted-e2e.md` | Native Android verification. | 2026-09-01 |
| `agent-docs/operations/github-app-kms.md` | CI GitHub App KMS signing and token lifecycle. | 2026-11-16 |
| `agent-docs/operations/device-sync-ingestion-invariants.md` | Device-sync ingestion, recovery and continuation. | 2026-11-16 |
| `agent-docs/operations/database-transaction-starvation-audit.md` | Database critical-section reliability. | 2026-08-09 |
| `agent-docs/operations/stripe-effect-compatibility-cutover.md` | Hosted billing operations. | 2026-08-28 |

## References

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/references/README.md` | Reference-pack conventions. | 2026-03-12 |
| `agent-docs/references/repo-scope.md` | Repo scope and routing boundaries. | 2026-04-06 |
| `agent-docs/references/testing-ci-map.md` | Which tests and CI jobs prove which behavior. | 2026-11-27 |
| `agent-docs/references/hosted-runtime-protocol.md` | Runner lifecycle, checkpoints, mailbox, wakes and delivery. | 2026-12-03 |
| `agent-docs/references/hosted-postgres-runtime.md` | Postgres admission, owner authority, claims, dormancy and member return. | 2026-12-01 |
| `agent-docs/references/hosted-temporal-orchestration.md` | Hosted Temporal orchestration and release admission. | 2026-09-11 |
| `agent-docs/references/app-state-machines.md` | Cross-repo state families, invariants and transitions. | 2026-11-07 |
| `agent-docs/references/data-model-seams.md` | Data-model seam guidance. | 2026-04-07 |
| `agent-docs/references/health-entity-taxonomy-seam.md` | Health taxonomy metadata owner. | 2026-04-06 |
| `agent-docs/references/giant-file-composability-seams.md` | Oversized-file cleanup guidance (paused). | 2026-09-10 |
| `agent-docs/references/companion-presence.md` | Companion observations and diagnostics. | 2026-11-15 |
| `agent-docs/references/recap-show-contract.md` | Native pair recap presentation contract. | 2026-11-15 |
| `agent-docs/references/game-selfplay-qa.md` | Game self-play QA evidence. | 2026-11-09 |
| `agent-docs/references/epic-automatic-distribution.md` | Epic distribution API matrix and registration. | 2026-11-25 |
| `agent-docs/references/clinical-connector-expectations.md` | Hospital connector contracts and outstanding live evidence. | 2026-11-27 |
| `agent-docs/references/codebase-simplicity-audit-2026-11-11.md` | Simplicity audit findings and deferred work. | 2026-11-11 |
| `agent-docs/phone-calls/retell-phone-agent.md` | Retell phone agent prompt, authority and transfer. | 2026-06-25 |
| `agent-docs/phone-calls/retell-analysis-fields.md` | Retell analysis fields and transcript retention. | 2026-06-25 |

## App and Package Docs

| Path | Purpose | Last verified |
| --- | --- | --- |
| `apps/web/README.md` | Hosted Web setup, runtime, build and deploy contracts. | 2026-12-04 |
| `apps/web/src/lib/health-wins/engine/README.md` | Health win candidate rules and fixtures. | 2026-11-26 |
| `apps/web/src/lib/game/progress/lab-norms.md` | Lab percentile sources and method. | 2026-11-25 |
| `apps/cloudflare/README.md` | Hosted execution plane, Codex builds and `cf` operations. | 2026-12-02 |
| `apps/cloudflare/DEPLOY.md` | Hosted deploy procedure. | 2026-11-25 |
| `apps/cloudflare/scripts/benchmark-workspace-restore.md` | Encrypted workspace restore benchmark. | 2026-09-04 |
| `packages/assistant-runtime/README.md` | Headless hosted runtime, Linq claims and enrichment retries. | 2026-11-15 |
| `packages/clinical-records/README.md` | Pure Clinical Records contracts. | 2026-12-01 |
| `packages/device-syncd/README.md` | Wearable ingestion and reconciliation. | 2026-04-02 |
| `packages/gateway-core/README.md` | Reply-route inference and route vocabulary. | 2026-11-02 |
| `packages/health-metrics/README.md` | Metric contracts, catalogs, ranges and formatting. | 2026-09-10 |
| `packages/hosted-execution/README.md` | Shared hosted execution contracts and client. | 2026-03-28 |
| `packages/messaging-ingress/README.md` | Stateless messaging ingress. | 2026-04-02 |
| `packages/operator-config/README.md` | Operator configuration and channel contracts. | 2026-11-02 |
| `packages/query/README.md` | Query projection ownership. | 2026-09-13 |
| `packages/runtime-state/README.md` | `.runtime` taxonomy and hosted state rules. | 2026-07-16 |
| `packages/vault-usecases/README.md` | Vault usecases over core, importers and query. | 2026-05-02 |
| `packages/core/bench/README.md` | Docker import/hydration repro and CPU latency budgets. | 2026-09-04 |
| `packages/core/bench/container-sizing.md` | Runner latency and memory benchmarks. | 2026-11-30 |
| `packages/query/bench/README.md` | Synthetic query resource measurements. | 2026-09-09 |
| `packages/vault-usecases/bench/README.md` | Experiment-progress timing. | 2026-09-11 |
| `packages/vault-usecases/bench/wearable-sources.md` | Source-health benchmark. | 2026-09-13 |

## Plans and Generated

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/PLANS.md` | Plan lifecycle and the 14-day active-plan limit. | 2026-12-04 |
| `agent-docs/exec-plans/active/` | In-flight task plans. | 2026-12-04 |
| `agent-docs/exec-plans/tech-debt-tracker.md` | Debt register. | 2026-03-12 |
| `agent-docs/generated/README.md` | Generated-doc conventions. | 2026-04-02 |

## Research and Audits

Point-in-time evidence, not operating policy.

| Path | Purpose | Last verified |
| --- | --- | --- |
| `agent-docs/research/2026-06-25-imessage-line-flag-evidence.md` | iMessage line flag investigation. | 2026-06-26 |
| `agent-docs/research/2026-07-10-junction-labs-commerce-and-fulfillment.md` | Junction lab-ordering proposal. | 2026-07-10 |
| `agent-docs/research/2026-07-16-codex-session-architecture-audit.md` | 30-day Codex session audit. | 2026-07-18 |
| `agent-docs/research/2026-08-05-ios-android-companion-parity-audit.md` | Mobile companion parity audit. | 2026-08-05 |
| `agent-docs/research/2026-08-13-alternating-routine-set-resolution.md` | Alternating-routine set attribution root cause. | 2026-08-13 |
| `agent-docs/research/2026-08-23-vault-cli-error-recovery-audit.md` | Vault CLI error-path audit. | 2026-08-24 |
| `agent-docs/research/2026-09-11-junction-historical-sweep-efficiency.md` | Junction history sweep rationale. | 2026-09-11 |
| `agent-docs/feature-user-story-audit/README.md` | Feature user-story audit overview. | 2026-06-21 |
| `agent-docs/feature-user-story-audit/gap-triage.md` | Audit gap triage. | 2026-06-21 |
| `agent-docs/feature-user-story-audit/parse-warnings.md` | Audit parser warnings. | 2026-06-21 |
| `agent-docs/feature-user-story-audit/testing-errors.md` | Audit test errors. | 2026-06-21 |

## Conventions

- One row per doc, one short purpose. What a doc says belongs in that doc.
- Add, remove or move a row with its doc; `pnpm docs:gardening` fails on an
  unindexed doc or a missing target, and `pnpm docs:hygiene` enforces sizes.
- `pnpm docs:drift` requires this file to change with any agent doc: update the
  row's `Last verified` date and purpose. Change notes go in the PR, not here.

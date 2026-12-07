# Web API, Auth/Crypto, and Companion Route Latency Optimizations

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

## Goal

Cut end-to-end latency across `apps/web` API routes and shared auth/crypto/data paths with minimal complexity: eliminate redundant DB queries, KMS unwraps, duplicate signature verifications, serial I/O waterfalls, over-fetching, and unnecessary cold-start module loading, while preserving every auth, consent, suspension, privacy, crypto root-scoping, and backward-compatibility invariant.

## Success criteria

- Request-scoped domain-root unwrap caching in `readHostedAuthSession` eliminates redundant DB reads + KMS decrypts across bearer-authenticated routes without caching `control`/`device` roots across requests.
- Duplicate ML-DSA-65 verification on DB-loaded domain root envelopes is eliminated while preserving independent signature verification on untrusted/prewarm envelopes.
- Companion admission supports opt-in v2 (`X-Murph-Companion-Admission-Version: 2`) returning `{ ok: true, messagingSetupRequired, contactAction }` via a single shared helper with `initial-onboarding`, while preserving exact v1 `{ ok: true }` for existing clients.
- Hot iOS-facing routes (heartbeat, health feed/profile/board, game home/mutations/media, status, unread, time, commitments, progress, numbers/meals/journal, connect-sources, contact-methods, clinical sources, connected-apps, foods/supplements, stripe webhook) cut redundant DB/KMS/signing waves via owner-local tightening and parallelization.
- Focused unit/route/Postgres tests prove query/KMS reductions, v1/v2 compatibility, and preserved security/privacy invariants.
- `pnpm verify:workspace-boundaries`, `pnpm deps:guard`, `pnpm docs:hygiene`, `pnpm docs:gardening`, `pnpm complexity:diff`, typecheck, and ReviewGPT pass on the pushed PR head.

## Scope

- In scope: `apps/web` shared auth/crypto helpers, public/companion/game/health/progress/catalog/stripe-webhook routes and their owning `apps/web/src/lib/**` modules and tests.
- Out of scope: `packages/*`, `apps/cloudflare/*`, `apps/web/app/api/internal/**`, hosted runtime/ingress/mailbox/group/poll/custom-connection paths (handled in a separate PR), and any Prisma schema migrations not backed by measured query plans.

## Constraints

- Technical constraints:
  - Never cache `control` or `device` domain roots across requests (`ARCHITECTURE.md`).
  - Default `POST /api/device-sync/companion/admission` (no v2 header) must return exact `{ ok: true }`.
  - Never weaken auth/session freshness, consent, suspension, revocation, or block checks.
  - Keep database transactions short with external work outside; move only genuinely best-effort post-commit wakes to `after()`.
  - Prefer deleting redundant work and reusing canonical owners over adding abstractions or caches.
Completed: 2026-12-06

# Agent Engine, Hosted Runtime, Cloudflare, Ingress, and CLI Latency Optimizations

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

## Goal

Cut end-to-end latency across Murph's agent hot reply path, hosted runtime, messaging ingress, Cloudflare Worker/egress, internal runtime callbacks, agent-called dynamic tools, and Vault CLI/Query hot paths with minimal complexity: delete full-history scans on foreground turns, use tail-first exact-bookmark resume reads, bound Linq DM outreach eligibility to one SQL query, eliminate redundant directory ensures/SQLite opens/wake decryptions/KMS unwraps, batch multipart receipt catch-up and iMessage engagement checks, stream unchanged egress bodies, and offload non-critical post-commit/advisory work.

## Success criteria

- Foreground turns do zero outbox file scans on empty delivery-ID turns and read only the exact turn delivery boundary on nonempty turns (preserving ordered predecessors/siblings, parked approvals, and publication obligations).
- Warm Codex native resumes read transcripts tail-first by exact bookmark with full-read fallback on cold/rotated/missing boundaries, and skip foreground navigation snapshot refreshes before provider start.
- Linq DM outreach eligibility resolves in one bounded SQL query inside admission instead of unbounded reads plus serial membership/signup loops.
- Clinical document ticket issuance and poll listing share a request-scoped domain-root unwrap cache (eliminating repeated KMS decrypts), custom MCP gateway removes redundant member reads and offloads `lastUsedAt`, game chat photo authorization decrypts the accepted wake once per phase, and internal callback routes consume signed JSON once with env-keyed keyring caching and narrowed effect-owner selects.
- Cloudflare Worker skips unused runtime crypto on fresh no-snapshot/no-secret launches, streams unchanged Linq/Telegram egress POST bodies, and settles transcription usage non-blockingly after persisting the native pending receipt.
- Vault CLI/Query hot paths eliminate redundant graph traversal (`knowledge`), serialize-less registry reads (`registries`), broad event-kind normalization (`workout-live`), and hosted dotenv discovery (`cli-entry`).
- Focused tests prove every latency/call-count reduction and preserved invariant; all workspace guards, typechecks, `complexity:diff`, and ReviewGPT pass on the pushed PR head.

## Scope

- In scope: `packages/assistant-engine`, `packages/assistant-runtime`, `packages/query`, `packages/vault-usecases`, `packages/cli`, `apps/cloudflare`, `apps/web/app/api/internal/**`, and internal/ingress/tool owners under `apps/web/src/lib/**` disjoint from PR #5710.
- Out of scope: Public/companion/game/health/progress/catalog/Stripe routes modified in PR #5710, cross-request `control`/`device` root caching, and multi-phase Worker/Web rollout negotiation shims.

## Constraints

- Technical constraints:
  - Keep every change strictly deploy-order-independent with zero multi-phase rollout shims.
  - Never cache `control` or `device` domain roots across requests (`ARCHITECTURE.md`).
  - Preserve every auth, lease/fencing, signature verification, replay-protection, consent, suspension, and crash-recovery invariant.
  - Keep database transactions short with external network work strictly outside.
Completed: 2026-12-06

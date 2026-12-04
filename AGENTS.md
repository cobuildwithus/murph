# AGENTS.md

Build the requested outcome with the smallest maintainable change; prefer
removing or deriving behavior over adding machinery. Owner docs hold details.

## Precedence

System and developer instructions, then the user's task and established
authorization. In the repo: this file, then
`agent-docs/operations/agent-workflow-routing.md`, then the owner doc. Skills
and examples add no authority. Resolve routine choices yourself; ask when a
conflict materially changes scope, product behavior, or permission.

## Task Router

Find owners in `agent-docs/index.md`; read only the affected sections.

| Task | Read first |
| --- | --- |
| Code, tests, config | `ARCHITECTURE.md`, `docs/contracts/00-invariants.md`, `agent-docs/ARCHITECTURE_GUIDANCE.md` |
| Verification, completion | `agent-docs/operations/verification-and-runtime.md`, `agent-docs/operations/completion-workflow.md` |
| Product behavior | `agent-docs/PRODUCT_SENSE.md`, `agent-docs/PRODUCT_CONSTITUTION.md`, `agent-docs/operations/product-ux.md` |
| Hosted Web UI | `agent-docs/FRONTEND.md` |
| Murph prompts, tools, replies | `.agents/skills/verify-murph-assistant/SKILL.md` |
| iMessage/SMS, provider prompts | `agent-docs/operations/imessage-deliverability.md` |
| Auth, secrets, dependencies | `agent-docs/SECURITY.md` |
| Concurrency, retries, queues | `agent-docs/RELIABILITY.md` |
| Cloudflare | `apps/cloudflare/README.md`, official Cloudflare docs |
| Test selection | `agent-docs/references/testing-ci-map.md` |
| Marketing, Health Commons | `agent-docs/product-marketing-context.md`, `agent-docs/product-specs/health-commons.md` |

## Hard Rules

- Keep secrets, `.env*` contents, personal identifiers, local usernames, home
  paths, and private production data out of artifacts and published output. Use
  synthetic examples; never copy or closely paraphrase screenshots, transcripts,
  or feedback into source, fixtures, docs, or PRs.
- Never read, download, or inject production secrets, or build a workaround;
  explain the blocked step and ask about a reviewed hosted path. Sole exception:
  opaque Temporal diagnostics per
  `agent-docs/references/hosted-temporal-orchestration.md`, read-only unless the
  task explicitly permits a mutation.
- A Cloudflare rollback (older version or alias repoint) needs explicit
  permission for that exact rollback.
- Before any operator-initiated member message (Ops or any channel), show
  the message and recipient and get explicit confirmation immediately before
  sending. A request to investigate or contact them is not that confirmation.
- Preserve unrelated edits and active work. Before resuming a PR, establish
  ownership from its head, worktree, and handoff; ambiguity or unexpected head
  movement blocks mutation until an explicit handoff.
- Signal only processes this session started and provably owns; no broad
  process-name kills or forced worktree cleanup.
- Search only the repo or explicit task roots, never a home or filesystem root.
- Prove a bug's cause before fixing it. Keep product-critical success paths,
  canonical state ownership, and production auth/runtime invariants under test.
  Database work follows the invariants' load/fanout rules: bounded collections,
  short database-only transactions, external work outside them.
- Never silence type errors with `as any` or an unproved `as unknown` cast.
- `pnpm verify:workspace-boundaries`, `deps:guard`, `docs:hygiene` and
  `docs:gardening` enforce workspace boundaries, dependency and lockfile
  policy, doc sizes, the doc index and the `https://www.withmurph.ai` origin.

## Workflow

- Carry authorized work through verification, review, and a scoped commit
  unless told `review first` or `do not commit`.
- The routing doc owns worktrees, plans, and Frog.
- ReviewGPT runs only for changes listed in
  `agent-docs/operations/completion-workflow.md` § Final ReviewGPT Eligibility.
- Update the owner doc when its contract changes.

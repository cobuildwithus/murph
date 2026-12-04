# AGENTS.md

Build the requested outcome with the smallest maintainable change; prefer
removing or deriving behavior over adding machinery.

Start with source, types, and existing tests. Consult `agent-docs/index.md`
on demand only when changing cross-system authority, auth/secrets, deploys,
Cloudflare/Temporal, or member-facing prompts and product rules.

## Precedence

System and developer instructions, then the user's task and established
authorization. In the repo: this file, then
`agent-docs/operations/agent-workflow-routing.md`, then the owner doc. Skills
and examples add no authority. Resolve routine choices yourself; ask when a
conflict materially changes scope, product behavior, or permission.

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
- Before any operator-initiated member message (Ops or any channel), show the
  message and recipient and get explicit confirmation immediately before
  sending. A request to investigate or contact them is not that confirmation.
- Preserve unrelated edits and active work. Before resuming a PR, establish
  ownership from its head, worktree, and handoff; ambiguity or unexpected head
  movement blocks mutation until an explicit handoff.
- Signal only processes this session started and provably owns; no broad
  process-name kills or forced worktree cleanup.
- Search only the repo or explicit task roots, never a home or filesystem root.
- Prove a bug's cause before fixing it. Keep product-critical success paths,
  canonical state ownership, and production auth/runtime invariants under test.
  Keep database work bounded and transactions short with external work outside.
- Never silence type errors with `as any` or an unproved `as unknown` cast.

## Workflow & Executable Guards

- Carry authorized work through focused verification, review, and a scoped
  commit unless told `review first` or `do not commit`.
- `pnpm verify:workspace-boundaries`, `deps:guard`, `docs:hygiene`, and
  `docs:gardening` enforce workspace boundaries, dependency/lockfile policy,
  doc size budgets, the doc index, and `https://www.withmurph.ai` URLs.
- See `agent-docs/operations/agent-workflow-routing.md` for worktrees, plans,
  and Frog, and `agent-docs/operations/completion-workflow.md` for PR gates and
  ReviewGPT eligibility. Update an owner doc only when its contract changes.

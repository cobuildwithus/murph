# Plans

Plan only when work needs durable coordination, is high-risk or cross-cutting,
or will span more than one turn. File count alone never requires one; a bounded,
single-turn landing of a user-supplied patch may skip it.

- Active plans live in `agent-docs/exec-plans/active/`, are task-owned and
  branch-local, and expire after 14 days without a commit (`pnpm docs:hygiene`).
- Open with `scripts/open-exec-plan.sh`. For plan-bearing work, the candidate
  commit uses `scripts/finish-task`, before the PR is marked Ready; a later
  closeout push costs another full CI run. If overlapping edits block a scoped
  commit, still close the plan with `scripts/close-exec-plan.sh`.
- A closed plan is a snapshot, never current guidance; correct it in the same PR
  until merge. Completed history lives in git and PRs; see
  `agent-docs/exec-plans/completed/README.md`.
- Debt lives in `agent-docs/exec-plans/tech-debt-tracker.md`.

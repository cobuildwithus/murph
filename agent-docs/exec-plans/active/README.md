# Active Execution Plans

Only in-flight, task-owned plans belong here. `agent-docs/PLANS.md` owns the
lifecycle: finish plan-bearing work with `scripts/finish-task`, or close an
abandoned plan with `scripts/close-exec-plan.sh`. `pnpm docs:hygiene` fails on a
plan with no commit in 14 days.

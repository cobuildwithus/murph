---
name: frog
description: Record repository-actionable developer friction with Frog. Use when tooling, documentation, APIs, tests, builds, or repository conventions force a workaround, waste time, or repeatedly confuse an agent; inspect unresolved entries before improvising around the problem.
---

# Frog

Log developer friction while the evidence is fresh, apart from product feedback
and runtime issues.

- Log only in tasks that authorize repository edits (a tracked plan edit
  counts). Otherwise mention the friction in the handoff. Logging never delays
  the requested outcome.
- Before a workaround, run `scripts/frog list` and reuse a matching entry or
  issue; never add a title variant.
- For new, reproducible, repo-actionable friction, pipe a specific title, a
  blank line and a body with `## Expected Behavior`, `## Current Behavior`,
  `## Possible Solution` (optional), `## Minimal Reproducible Example`
  (synthetic) and `## Context` into `scripts/frog log`. Never log an empty
  "no friction" entry.
- Read back the returned `friction.md` and commit it with the task;
  `scripts/finish-task` refuses to finish without it. If a scoped commit is
  blocked, keep the entry and report the blocker. The Frog Action publishes;
  never publish yourself.
- Entries and Frog issues are public. Use synthetic data only: no user or
  provider data, transcripts, health information, member ids, credentials, raw
  logs or command output, usernames or home paths. Closing an issue deletes
  nothing.
- Not for product feedback, support escalation, production runtime failures,
  machine-specific setup, global tooling complaints or model friction.

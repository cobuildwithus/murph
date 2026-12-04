---
name: crabbox
description: Run Murph's heavy completion checks (`pnpm test:diff`, `pnpm verify:acceptance`) on the dedicated static macOS SSH worker instead of this machine. Use for a finite, CPU-heavy check; edits, review, commits and anything that needs local environment state stay local.
license: Apache-2.0
---

# Murph Crabbox verification

Run the normal command with `MURPH_VERIFY_EXECUTOR=ssh` plus the three
`MURPH_VERIFY_SSH_{HOST,USER,PORT}` values. The dispatcher freezes the Git
candidate, refuses an unsafe tree, runs one job per worker and fails fast when
busy. Setup and recovery live in
`agent-docs/operations/verification-and-runtime.md` § Dedicated static macOS
worker.

- Stage new source fully; never stage private data to pass the refusal.
- Send no secrets: no `--allow-env`, `--env-from-profile`, env globs, `.env`
  files or tokens. Checks needing Vercel development state stay local
  (`MURPH_VERIFY_REQUIRES_VERCEL_ENV=1`).
- Don't swap in ad-hoc `crabbox run` commands or worker overrides.
- One remote run per head; retry an unchanged head only after an
  infrastructure failure, and say why.
- Evidence records the command, result, timing and `profile=static-ssh` line,
  never the host, account or local paths.

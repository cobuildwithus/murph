---
description: One-pass seam audit prompt for apps/web browser-vault and experiment composition seams
---

# `apps/web` Browser Vault And Experiment Composition

## Scope

- `apps/web/src/lib/{browser-vault/**,experiments/**,health-commons/**}`
- `apps/web/app/api/settings/vault-export/session/route.ts`
- `apps/web/app/(dashboard)/experiments/**`
- directly coupled `apps/web/test/**`

## Focus

- browser-vault private overlay vs public protocol composition
- experiment detail composition boundaries

## Prompt

Review the browser-vault and experiment-composition seam in `apps/web` using the scope above. Focus on concrete bugs in browser-vault privacy boundaries and any UI/data-composition path that copies public protocol truth into private state or exposes private run data incorrectly. Return only evidence-backed findings from current code, prioritizing concrete regressions and behavior-preserving simplification targets that keep private overlay responsibilities sharply separated. For each finding include `severity`, `file:line`, `issue`, `impact`, and `recommended fix`; list risk findings first, then simplification findings, and say explicitly if a category has no findings.

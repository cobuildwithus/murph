# One thing per result and row across the You tab

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

## Goal

- Every screen of the Health You tab tells a member the same thing about one lab result or row: the blood list,
  the result page, the row, its bar and its years. Fix the contradictions that change no age or years, and keep
  a durable checker that fails on any new one.

## Success criteria

- `apps/web/test/health-you-cross-screen.test.ts` passes with each fixed class removed from its known list, by
  default and with `CROSS_SCREEN_PERSONAS=all`.
- No age, years or gain changes on the reference personas or goldens.
- Every new contract field is optional, so released apps still decode.

## Scope

- In scope: one result per analyte across catalog keys, comparator results listed, same-day conflict fallback,
  worked-out values on their page, a fasting glucose page, one value writer with `valueText`, the mcg/dL alias,
  exclusive limits, `labFlag` on rows, rows that cost nothing listing Healthy, the whole joint visits answer.
- Out of scope: the unit allowlist, "(calc)" units and mixed-specimen white counts (they change ages; another
  PR), pricing comparator results, and the companion app's own changes.

## Constraints

- Technical constraints: shared view contract with the companion; optional fields only; cache schema bump.
- Product/process constraints: synthetic data only; one commit per fixed class.

## Risks and mitigations

1. Risk: a marker key a stale app requests disappears when two catalog keys merge.
   Mitigation: the newest draw's key is published, as today for the newest; the detail read returns null as it
   does for any missing key.
2. Risk: grouping by analyte merges two tests that differ.
   Mitigation: only catalog aliases the projection already treats as one analyte merge.

## Tasks

1. Commit the checker with its known list.
2. One commit per fixed class, each removing its known entry.
3. Bump the cache schema, refresh goldens, changelog, PR.

## Decisions

- Same-day copies under two catalog keys that disagree fall back to the latest day that resolves.
- A value exactly on an exclusive limit draws no band: the band cannot show it outside.
- A comparator result is listed and paged; the engine still leaves it out, so a row priced from an older draw
  stays a known class until pricing changes.
- A worked-out value is read against the newest same-unit lab report of the same test, with its flag worked
  out fresh from the worked-out value; with no such report it carries no range.
- A flagged dot never sits on Healthy's edge: a model bar that would put it there is not sent.
- A row whose years round to nothing and that has nothing to gain lists Healthy, which drops its bar under the
  existing agreement rule. Lab-flagged rows stay in Needs work.
- Rows below target but better than average (Needs work with negative years) are the owner's call and recorded
  as by design in the checker.

## Verification

- Commands to run: the cross-screen suite (default and all personas), health-you and health-wins suites,
  typecheck, lint, `pnpm complexity:diff`, changelog and PR-body checks, the local vault run.
- Expected outcomes: all pass; vault classes remaining listed in the PR handoff by key only.
Completed: 2026-12-06

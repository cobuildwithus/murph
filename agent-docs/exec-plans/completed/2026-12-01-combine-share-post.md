# Combine share post

Status: completed

## Problem

A member who finishes the Murph Combine can't post it. The owner wants it shared
as a post friends can see without updating the app, with each test's rank shown
plainly (Paper p-G-0: a metal Top N chip per test).

## Design

- Engine: a `combine` card kind with two picture-only chart types,
  `combine_shape` (the cover) and `combine_tests` (Strength or Movement).
  `buildCombineCards` makes the cover, then a card per part that has tests.
  Test rows carry only key, title, value, unit, percentile and label.
- Pictures: `pictures/combine.tsx` renders both chart types (registry entries).
  The cover draws ranked tests as one shape when three or more are ranked,
  else lists the tests. Part cards show up to four tests, best rank first, each
  with its chip (gold ≥99, silver ≥95, bronze ≥90, green ≥75, words ≥60).
- Session read (`readCombineShare`): the published check-in by action ID, else
  the member's own accepted mailbox request (`readAcceptedCombine`) with no
  rejected outcome. Ranks come from `combineResult`. The group is "men/women of
  similar age", never the age band. Modeled years are not shared.
- Candidates: `combine:<sessionId>:<part>`, built with `prepareRecordedCandidate`
  (original and Hide my numbers), previewed by
  `GET /api/game/v1/health/combine/sessions/:id/cards`, rebuilt at post time
  and checked by `specRevision`. All Combine picks in a post share one session.
  They are create-only, like See yours and payoff picks.
- `GET wins/:id/picture` resolves `combine:` candidates.

## Not in this change

- The iOS share entry point: murph-ios #855 (Share on Murph and the share
  sheet on the results page), stacked on the picture bridge, murph-ios #853.
- Pull-up norms: pull-ups show their number without a rank until a reference
  table exists. Adding one is a server-only change.

## Verification

- `combine.test.ts`: cards, real PNG renders, the cards route, pick resolution,
  request rules. `share.test.ts`: published read, mailbox fallback, rejection,
  another member's request. `pictures.test.ts`: the `combine:` picture branch.
  The golden card fixture includes the three Combine cards.
- Web typecheck, oxlint, production build and OG trace check.

ReviewGPT is waived by the owner (2026-11-29). The Codex account is at its usage
limit until 2026-12-05, so the parent reviewed the diff.

## Outcome

- Web: the `combine` card kind with `combine_shape` and `combine_tests`
  pictures, `GET health/combine/sessions/:id/cards`, `combine:` picks resolved
  at post time (409 `HEALTH_COMBINE_CHANGED` on a changed card, 400 across
  sessions), the `combine:` picture branch, and `readCombineShare` with the
  mailbox fallback.
- Verified: focused vitest (`combine`, `share`, `pictures`, golden cards), web
  typecheck, oxlint, production `next build` and `og-assets:trace-check`.
- Pictures checked by eye at full and sparse sessions (cover radar with three
  or more ranked tests, list below that; Strength and Movement tiles with
  metal chips).
Updated: 2026-12-01
Completed: 2026-12-01

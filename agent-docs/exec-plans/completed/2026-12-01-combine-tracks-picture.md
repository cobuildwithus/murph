# Combine tracks picture

Status: completed

## Problem

The owner picked a different Strength and Movement picture for the Combine
share than the one shipped in #5537 (Paper p-G-0, "Rank for every test · 2 a
line with your dot": "honestly lets just ship this one for now"). They also
asked what a card shows when no test scores well. The shipped cover still
plotted tests below average, and their percentiles left the server in the card
data.

## Design

- `combine_tests` picture: up to four tiles in the order the tests were taken.
  Each tile has the number, its unit and the test's short name. A test at
  average or better gets a track: the middle is average for the group, and the
  dot is the member. The top 10% also show their rank and a metal dot (gold for
  the top 1%, silver for 5%, bronze for 10%). The footer says what the middle of
  each line means, naming the group without its age band.
- `shared()` in `engine/combine.ts` keeps a test's percentile only from the
  50th up. Its label still needs the 60th. So nothing below average reaches a
  friend's card, the cover's shape, or the card data.
- When nothing is at average or better, the tiles show numbers only, and the
  footer reads "Murph Combine".
- The sparse cover's test lines are tighter, so they no longer crowd the
  headline.

## Not in this change

- The tiles' small test icons from the mock. They are SF Symbols, licensed for
  app UI, so server-drawn pictures would need icons of their own.
- Progress since the last Combine (the "none good" retake and first-Combine
  states in Paper). The owner chose to ship this layout first.

## Verification

- Focused vitest: `combine.test.ts` (a test below average loses its percentile
  and label), `share.test.ts`, `pictures`, golden cards.
- Web typecheck, oxlint, production build and OG trace check.
- Rendered PNGs checked by eye: strong and none-good sessions, Strength,
  Movement and both covers.

ReviewGPT is waived by the owner (2026-11-29). The Codex account is at its usage
limit until 2026-12-05, so the parent reviewed the diff.

## Outcome

- Shipped the tracks picture and the below-average rule with no app change:
  builds with murph-ios #853 draw it as soon as the server deploys.
Updated: 2026-12-01
Completed: 2026-12-01

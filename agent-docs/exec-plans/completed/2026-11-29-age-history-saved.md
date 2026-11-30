# Saved weekly age history

Status: completed
Created: 2026-11-29
Updated: 2026-11-29

## Goal

- The You age chart follows the estimate Murph actually showed each week,
  instead of rebuilding every past week with the current model on each read.

## Success criteria

- Each ready computation saves one sealed point per member per local Monday
  week with the model version, and later computations that week replace it.
- `ageDetail.history` serves saved weeks; only weeks before the first saved
  week are recalculated, each flagged `reconstructed: true`.
- `historyLabel` states which weeks are saved and which are recalculated.
- Members without a ready estimate read and write no saved weeks.
- No engine, model or `views.ts` change, so the R24/R25 age-model work does not
  collide.

## Scope

- In scope: `health_age_week` table and additive migration, the private read
  path, the contract flag, the weekly age change notice, privacy inventory,
  architecture row and the health-you README.
- Out of scope: iOS presentation of the flag or label (the shape change is
  additive and the current chart keeps working), the 12-week `weeks` pace rows,
  Settings export of the derived history.

## Constraints

- Technical constraints: crypto stays outside the database transaction; the
  write joins the existing conditional cache publication; bounded reads.
- Product/process constraints: owner asked for the least machinery; ReviewGPT
  waived by the owner, Codex bug hunt instead.

## Risks and mitigations

1. Risk: concurrent computations write different weeks or values.
   Mitigation: only the cache publication winner upserts, in the same
   transaction, so the saved row always matches the served view.
2. Risk: a model update mid-week.
   Mitigation: the week row is replaced with the new model's value and version;
   earlier weeks keep what was shown, so the chart shows a real step.
3. Risk: deploy skew with old Web functions.
   Mitigation: additive predeploy table; old functions never read or write it;
   the new flag is optional so old caches still parse; schema version 11 makes
   new functions recompute once.
4. Risk: the weekly age change notice depended on points exactly 7 days apart.
   Mitigation: compare the latest point with the previous calendar week's.

## Tasks

1. Table, migration and seal target.
2. Read saved weeks, merge, seal this week's point with the view and upsert
   with the publication.
3. Notice comparison by calendar week.
4. Tests: mocked composed read path, Postgres upsert and cascade.
5. Privacy inventory, ARCHITECTURE.md row, README paragraph.

## Decisions

- Save on computation, not a cron: every served view is a computed one, so
  saving with the cache publication captures exactly what was shown with no
  new job. Weeks without any computation have no point, and the line joins
  its neighbours.
- Keep reconstructed weeks before saving began, flagged: hiding them would
  leave every existing member with a single dot (the iOS chart draws nothing)
  for a week and a few dots for months. They age out of the 52-week window.
  Weeks after saving began are never filled with reconstruction.
- Last value of the week wins, so the current week's point equals the headline.
- Point date is the day it was computed; the chart plots by date.
- The reconstruction cutoff is the member's first saved week ever, not the
  first one still in the chart's year. The read takes 53 rows newest first, so
  an older row proves saving began before the year; only rows in the year open.
- An unreadable saved point is omitted with a warning instead of failing the
  whole view; root and provider failures still fail.
- The label says "Murph's last estimate for that week", because a pin viewer or
  the readiness check can compute the week's value without the owner opening it.

## Review outcomes

Codex bug hunt (c7) on the candidate:

1. P2 privacy baseline test lists HostedMember fields: accepted, added
   `healthAgeWeeks`.
2. P2 skipped weeks gain reconstructed points once the first saved week ages out
   of the year: accepted, cutoff now uses the earliest saved week.
3. P2 one unreadable point fails every detail: accepted, isolated with the
   secure box `return-null` mode.
4. P3 v10 and v11 functions fight over the cache during rollout: rejected as a
   code change. Every `YOU_SCHEMA_VERSION` bump has this one-window cost; the
   loser retries. Recorded in the PR deployment notes with rollback gaps.
5. P3 "the age Murph gave you" overclaims: accepted, label reworded.

## Product UX

- Effort: Product change.
- Outcome: the chart's saved weeks no longer move when the model or data
  changes later.
- Affected people: existing ready members (backfill flagged, today saved);
  new members (first ready week starts the saved line); building or paused
  members (no chart, nothing saved); members who skip a week (no point).
- Done when: the composed read test shows saved weeks served as stored,
  backfill flagged and the current week saved once.

## Verification

- Commands to run: focused Vitest for `health-you-read`, the Postgres
  `health-you-cache-postgres` suite against an isolated migrated database,
  account data coverage, privacy baseline, web typecheck, oxlint on touched files,
  complexity diff.
- Expected outcomes: all pass; no drift for `health_age_week`.
Completed: 2026-11-29

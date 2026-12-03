# Health ideas: weeks younger for every idea the age model counts

Status: completed
Created: 2026-12-03
Updated: 2026-12-03

## Goal

Every weekly goal idea the age model counts shows "N wks younger". Before
this change, a typical Apple Watch member saw "For your heart" or "For sleep"
on every idea, because pricing came back empty. Ideas the model has no input
for (red light glasses, morning daylight, breathing, no drinks on weeknights)
stay in the list with no number. (Owner direction 12-03.)

## Causes found

- `price()` compared the goal's unrounded age with the current age rounded to
  a tenth of a year. That rounding is worth up to 2.6 weeks, so a real gain
  could round to zero or below and be dropped.
- Zone 2 and runs priced only through a `zone_intensity` row. No production
  source sets zone edges for Apple or Garmin sessions, so those members never
  have that row.
- Strength priced only through an existing `lifting` row, which needs logged
  or reported lifting.
- Bedtime and sauna had no pricing.

## Changes

- `FactorSwap.fill` lets `targetHeadline` price a kept dose of lifting or zone
  minutes when the evidence has no row for it yet. Lifting uses the same
  `liftingFactor` curve. Zone minutes use the zone row's steady level from the
  same dose curve and weight. Restricted profiles, pulse limits and
  questionnaire or hip activity rows still get no row. Without `fill`, nothing
  changes, so Needs work and the age are untouched.
- Goal pricing compares two kept doses of one factor, unrounded, so a
  slow-moving row's lag never counts as a gain (the zone row moves at most
  0.0004 years a day). A factor with a row moves it from its value. Cardio goes
  through the row the age counts it in now: the zone row, then the workout
  `aerobic` row. Only with none of those, and no questionnaire or hip activity,
  does it fill a zone row. The engine also never fills zone minutes over an
  `aerobic` row. Runs get no quote once the member has steps: the age then
  counts runs only in the day's steps, scored as a 9-day median that one more
  run a week doesn't move, and nets them out of zone minutes.
- Strength fills a lifting row only when there is none.
- Bedtime moves the sleep row by the minutes earlier on the nights kept,
  assuming the same wake time. Sauna moves an existing sauna row; the model
  counts sauna only for some members.
- `YOU_SCHEMA_VERSION` 24 rebuilds cached pages so the new weeks show on the
  next read.
- The iOS app stops showing the "For ..." line (murph-ios). The server keeps
  sending `good` until a build without it is out, because build 137 requires
  the field; delete it from the catalog and contract after that.

## Review

ReviewGPT round 1 (lane mountain) found one High issue, accepted: a filled
zone row deleted an existing `aerobic` row, so a member who already cycles got
a worse baseline and an inflated quote (50 weeks where real runs added
nothing). Fixed by pricing cardio through its current row as above, plus the
engine guard. The new cardio test fails on the reviewed head.

Round 2 (same thread) found one High issue in that fix, accepted: runs were
priced as a weekly-average step increase, but the steps row scores a median
that a weekly run day doesn't move, so the quote promised a gain the age would
never show. Runs now get no quote when the member has steps. The runs
assertion fails on the round 2 head.

## Verification

- `commitments/facts.test.ts`: an Apple member with no zone or lifting row gets
  weeks on zone 2, runs, strength and bedtime. Steps weeks match the unrounded
  comparison. Unmodeled ideas stay null. The test fails on the previous code.
- `engine/lifting.test.ts`: fill prices lifting and zone minutes only when asked.
- `commitments/facts.test.ts` cardio test: a rider with a saturated
  `aerobic` row gets no zone 2 quote and no filled zone row; a WHOOP member on
  confirmed standard zones prices zone 2 through the zone row.
- Health You suite (27 files) and web typecheck pass. Goldens regenerated:
  strength 41 weeks, steps 16 (was 21; the old figure counted the steps row's
  lag as a gain).
Completed: 2026-12-03

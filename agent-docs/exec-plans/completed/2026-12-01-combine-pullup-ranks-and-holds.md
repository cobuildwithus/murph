# Combine pull-up ranks and holds

Status: completed

## Problem

The owner wants pull-ups ranked ("my pullups are real good eg top 1%"). They
asked for thorough research first. After a Huberman clip with Andy Galpin
(front plank 60 s, side plank 45 s, push-up floors), they also want planks
and wall sits in the Combine. Pull-ups had no norms, so they showed a number
with no rank.

## Research

No representative adult pull-up table by age and sex exists. Fitness-site
tables trace back to the 1985 US school survey or to their own models. These
are the measured sources used here.

- **Pull-ups.** Aandstad 2021, Eur J Appl Physiol, doi:10.1007/s00421-021-04784-4,
  Online Resource 6.
  - Sample: Norwegian conscript selection 2017–2019, ages 17–21. 18,847 men
    and 11,927 women, from a third of each birth cohort.
  - Men, strict reps: 20th percentile 2, 30th 3, 40th 5, 50th 7, 60th 8,
    70th 10, 80th 11, 90th 13, 95th 15. The 10th did no strict rep.
  - Women: the 90th did 2 strict reps and the 95th did 4. Up to the 80th, none
    did a strict rep.
  - The author says the sample leans fit: means would be 3–8% lower for the
    whole cohort. Ranking against it understates a member, which is the safe
    direction.
- **Pull-ups and age.** No study measures pull-ups across adult ages. The only
  age-graded tables are military scoring standards (USMC, Polish MON), which
  are not distributions.
  - So each percentile shrinks with age as the same percentile of push-ups does
    from the 20s. That uses the Cooper push-up table already behind the
    Combine (NCJ 155768), the nearest bodyweight upper-body test.
  - Resulting men's top 5% / top 1%: 15 / 19 reps at 18–29, 11 / 14 in the
    30s, 9 / 12 in the 40s, 9 / 11 in the 50s, 8 / 10 in the 60s.
  - Women's top 14% / top 5% / top 1%: 1 / 4 / 8 reps at 18–29, and about
    1 / 3 / 6 in the 60s.
  - The top 1% (and a woman's first rep) follow the normal tail through the
    published 90th and 95th percentiles. The men's upper half fits a normal
    closely: mean 7, SD 4.9 predicts the published 60th–90th within one rep.
  - No rank past 69, where the push-up table ends.
- **Plank.** Strand et al. 2014, J Hum Kinet, doi:10.2478/hukin-2014-0011,
  Table 2.
  - Sample: forearm plank in 194 men and 275 women aged about 20.
  - Men: 10th percentile 62 s, 50th 110 s, 90th 201 s. Women: 35 s, 72 s,
    142 s.
  - McGill et al. 2010 (doi:10.3233/OER-2010-0181) found firefighters'
    average plank barely moved between their 20s and their 50s (111 to 155 s
    across groups). So one table serves to 59. That is conservative if the
    general public declines more.
  - The 95th and 99th follow the normal tail.
- **Side plank.**
  - Baseline: McGill et al. 2010, Table 3. A full side bridge in 181 students
    aged 17–25: men 97 ± 41 s, women 69 ± 26 s, right and left alike.
  - Age: Jacquemin et al. 2021, Sports Med Open, doi:10.1186/s40798-021-00338-2.
    400 French adults, 50 per sex per decade from 20 to 59. Their side bridge
    fell from about 100 s at 20–29 to 56 s at 50–59 for both sexes. Their
    version bends the bottom knee, so it supplies only the age decline. The
    baseline is McGill's full side plank.
  - Members time both sides and enter the shorter, which rests on the
    data showing right and left about equal.
- **Wall sit.** Jacquemin et al. 2021, Tables 6–7. Their quadriceps test is
  the Killy wall sit: back on the wall, hips and knees at 90°, thighs level.
  - Men: 93.6 ± 28.7 s at 20–29 and 69.0 ± 26.9 s at 50–59. Women: 88.7 ±
    29.7 s and 64.8 ± 32.2 s.
  - Mean and SD are interpolated between the two groups by age. No rank past
    59.
- **Galpin's standards** (front plank 60 s, side plank 45 s, push-ups 25+ for
  men and 15+ for women) are lab benchmarks, not percentiles. A 60 s plank is
  about the 10th percentile for young men and the 30th for young women.

## Design

- `stationPercentile` ranks `pullups_max` and the new `plank_hold`,
  `side_plank_hold` and `wall_sit`.
  - Published values are in `combine-norms.json`. The tails and age scaling are
    in code, with sources cited.
  - The broad jump's inline normal CDF becomes a shared `normal()`.
- Contracts:
  - Add the three holds as integer seconds, 0–600, which matches the app's
    seconds counter.
  - The session row limit becomes the station count.
- `health-metrics` gets `plank-hold`, `side-plank-hold` and `wall-sit`.
- The holds are strength tests. Plank and side plank come after pull-ups;
  the wall sit comes after squats.
- The app draws every station from the server (title, steps, unit), and its
  seconds counter already exists. So no app update is needed.

### Deploy order

The hosted runner re-parses each member action with its bundled contracts
(`parseMemberActionRequestV1`). A runner from before this change would reject
a Combine with a plank, and the whole session would fail to save. So this
change doesn't offer the holds yet (`awaitingRunner`). After the next runner
deploy, a small follow-up removes that list and raises the estimate from 30
to 40 minutes.

Murph Age is unaffected. The age model reads only stations on its own list
(`model.combine.stations`), and new keys pass through untouched.

## Verification

- Focused vitest:
  - `combine.test.ts`: every new table hits its published value; pull-ups
    reach Top 1%; ranks rise with reps at every age from 18 to 69; ages
    outside the studies get no rank; one session takes every station.
  - The health-you and health-wins suites.
- Contracts and health-metrics package tests, and the contracts artifact check.
- Web typecheck, oxlint and the production build.

ReviewGPT is waived by the owner (2026-11-29). The Codex account is at its usage
limit until 2026-12-05, so the parent reviewed the diff.

## Outcome

- Pull-ups are ranked against measured strict-rep data with an age curve.
  Plank, side plank and wall sit have norms and are ready to offer once the
  runner deploys.
Updated: 2026-12-01
Completed: 2026-12-01

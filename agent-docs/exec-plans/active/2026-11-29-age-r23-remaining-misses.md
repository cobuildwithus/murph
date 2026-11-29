# Murph Age R23: fix the remaining misses and measure watch wear

Status: in progress (owner waived the ReviewGPT plan review on 2026-11-29)
Owner ask (2026-11-29): fix every remaining issue in the R22 scorecard.

## Starting point

R22 is live (main `85dd6262e3`). On the 35,019 audited synthetic checks it misses 248:

| Misses | What fails | Root cause found so far |
| ---: | --- | --- |
| 200 | Single-factor contrasts outside the benchmark's literature band (136 too weak, 38 too strong, 26 zero) | (a) **Young-adult transport mismatch.** The scorer's `shrink(age)` is a smooth curve (0.22 at 20, 0.30 at 30, 0.68 at 40, 1 at 55, so 0.49 at 35). The benchmark assumes 0.30 up to 35, 0.70 below 50 and 1 after. 28 of the 38 too-strong misses are at age 35, which this explains on its own, e.g. smoking 4.90 / 0.49 × 0.30 = 3.0, inside [0.77, 3.76]. (b) **Literature shrinkage under the band floor.** Published lifestyle factors carry fixed multipliers (red meat 0.15, sedentary 0.20, gait 0.10, sauna 0.08). The benchmark band is 25–100% of the published CI (10–100% for proxies), plus 0.1 y slack. 108 of 136 too-weak misses are at ages 45–72. There the scorer's transport is 0.79 at 45, 0.89 at 50 and 1 from 55, so (b) is the main cause, with the transport adding to it below 55. (c) **ALT is zero-weight** in the clinical fit. The benchmark expects the North American low-ALT association (Asian cohorts go the other way). (d) **DBP at 30–44** contributes 0. |
| 31 | "Add a typical measurement" moves the age by 0.1–0.7 y | The typical value is the generator's broad-band median, while the scorer centers native markers on the transformed **mean** `mu` (not the median) and BMI on a weighted quantile mix. 11 cases at exactly 80 use a pooled 80+ median (a test artifact, per R18). |
| 11 | Weekly field checks | 5 two-week increases at −0.04 against ≤ −0.05; 5 three-day gaps change the headline by 0.1; 1 steady history with 2 of 4 weeks in band. |
| 6 | Synthetic age/sex centering | Men 65–80 median −2.7 (limit ±1), women 50–64 +1.05, p90 absolute gap 8.1–10.1 at ages 50–80 (limit 7.5). Measured NHANES sparse panels show the same pattern (older men −1.6; midlife women p90 10–11 y, upper decile driven by RDW, smoking and BMI). |

Outside the 248: with **unknown watch wear**, R21 deliberately stopped counting step declines. On the fresh-seed original protocol this missed 221 of 1,152 checks (R20: 116), including 110 real declines. The scorer already accepts measured wear (`wear_days` rows with `worn_min` and `wear_intervals_local_min`, see `apps/web/src/lib/health-you/engine/wear-days.ts`). No producer publishes them yet.

## Principles

1. **Real outcomes arbitrate.** (A1 has now run; see below.) The synthetic benchmark encodes assumptions (transport bands, a 7.5 y spread limit, ±1 y centering). The judge for centering and spread is calibration against NHANES linked mortality (1999–2018 through 2019, plus NHANES III with about 30 years of follow-up). Where the outcome data show the model is right and the test is wrong, correct the test with that evidence and report it as a test change, never as a model fix.
2. **No benchmark fitting.** Any parameter chosen to satisfy a benchmark band is declared as such. The rule is then validated on held-out material: new synthetic seeds, contrasts not in the benchmark, and NHANES waves not used to choose it.
3. **Keep the clinical fit's ranking.** Paired, survey-weighted, censoring-adjusted AUC of displayed age may lose at most 0.001 on each evaluation wave. Calibration may only improve.
4. **No discontinuities.** Every age transfer stays smooth across birthdays, with no step functions.
5. **Minimum moving parts.** Change centering constants and transfer curves before adding branches. Delete special cases that become redundant.

## Workstream A: model recalibration (research folder, R23)

Runs in `~/startup1/health-score-research/age/work-r23-*`, then freezes as `r23/`. The hosted port follows.

### A1 result: mortality calibration study (done 2026-11-29)

Report: `work-r23-calibration/REPORT.md`. 62,001 examined adults and 1,560 deaths across NHANES III and 1999–2018, linked through 2019, survey-weighted with PSU bootstrap intervals. Every wave informed development or was previously inspected, so no cohort is untouched. Read the results as calibration evidence, not out-of-sample validation.

- **Older men are not miscentered.** Men 65–79 in 2015–18 (BMI + dated smoking) had a median gap of −1.8 y, yet O/E at displayed age was 0.60 (0.39–0.92). Continuous 1999–2018: 0.75 (0.66–0.84). Moving them older would raise an already-high expected death count. Women 50–64 dated sparse median: 0.1 (−0.8 to 0.7). **Decision: keep the centers. The synthetic ±1 y median test is wrong for these cells.**
- **The spread is real risk.** Broad-panel slope ratio (observed log-hazard per gap year ÷ reference slope) 1.05 (0.97–1.14). Dated sparse 1.28 (1.09–1.46). A 25% gap shrink lost 0.0039 and 0.0074 AUC. **Decision: keep a gap multiplier of 1. Replace the universal 7.5 y p90 gate with panel-specific review triggers.** Measured p90 at ages 50–80 is up to 9 y for sparse panels, 13 y for the R19 panel and 25 y for all inputs.
- **Median centering hurts ranking.** Recentering every marker at contemporary medians lost 0.0041 and 0.0047 AUC. RDW alone moves the group median by −1 to −2 y with a worse Brier score. **Decision: keep each marker's center.** The "add a typical value" product test asserts a property the accurate model does not have, so correct it.
- **Young adults are compressed, not exaggerated.** Slope ratios: men 20–35 4.48 (2.43–6.54), women 36–49 1.88 (1.46–2.30), men 36–49 1.39 (0.93–1.86). Few deaths, so the intervals are wide. **Decision: do not lower `shrink(age)` at 35 to meet the benchmark's 0.30 transport. The 28 age-35 too-strong misses are test assumptions that the outcome data contradict.**
- The overall level overpredicts deaths (O/E about 0.8 in continuous NHANES, 0.65 in NHANES III). The likely causes are the 2016 national-table reference and healthy exam attendance. Monitor this. It is not a subgroup correction and is out of scope here.

### Revised model work

A2. **Weekly contract fixes (model).** For the 11 field misses: a three-day gap must not change the headline (README contract), and a qualified +3,300 step two-week increase must register at least 0.05 day. Fix the causes the scorer's own documentation contradicts. Explain the rest.

A3. **Published lifestyle multipliers (model, evidence-gated).** 136 contrasts sit below 25% of the published CI's weaker end, because of literature discounts such as red meat 0.15 and sauna 0.08. Where NHANES measures the exposure (diet recall red meat, TV and screen hours, sedentary time, gait speed, self-rated health and others), test raising the multiplier to the floor on linked mortality. Accept only if AUC loss is at most 0.001 per wave and calibration does not worsen. Where NHANES cannot test the exposure (sauna, racquet sports, olive oil, volunteering, teeth and others), raise to the 25% floor, following the owner's direction that published effects are wanted. Keep the overlap caps, which bind only when correlated factors co-occur. Disclose that this is a policy choice without an outcome check.

A4. **ALT and young DBP (model, evidence-gated).** Test the North American low-ALT association and the 30–44 low-DBP association on NHANES outcomes. Adopt them if they pass the same gate. Otherwise keep zero and correct the test with the evidence.

A5. **Evaluator revision (tests, with evidence).** Add an R23 evaluator profile alongside the frozen R20 audit. Keep the frozen audit and report both counts. Corrections, each citing A1:
- Centering: replace the ±1 y median and 7.5 y p90 thresholds with mortality-calibration criteria (O/E at displayed age no worse than at chronological age) plus panel-specific descriptive triggers.
- "Add typical": compare against the scorer's own exact-age reference contribution, not the generator's broad-band median.
- Young-adult transport band: align the benchmark's step assumption with the outcome slope evidence.

A6. **Qualification.** Compare R23 with R22 on the frozen 35,019 checks (report every pass-to-fail), the revised profile, fresh seeds, the lab, cuff, body and meal suites, and the NHANES panels (AUC, Brier, calibration). Then port to `apps/web/src/lib/health-you/engine` with full parity and the golden views regenerated.

## Workstream B: measured watch wear

B1 findings (Codex investigation, 2026-11-29):
- Junction's `stand_hour` timeseries returns interval samples typed `stood` or `idle`, with source type (watch, phone or unknown) and an optional device ID. Our importer sums the numeric value into a daily `stand-hours` total, which drops idle hours and their positions (`packages/importers/src/device-providers/junction.ts` `normalizeStandHourCount`).
- The companion app requests `.activity` and `.vitals(.heartRate)` but not `.standHour`, so no stand-hour samples arrive today. Production server config already includes `stand_hour`, so an app build is required.
- A stand-hour sample proves the watch was worn at some point in that hour, not for how many minutes. Treating hours × 60 as `worn_min` could make a shorter wearing day look like a real decline. True on/off-wrist times need SensorKit, a restricted research entitlement.
- Steps reach us as merged hourly statistics. Device-specific step samples exist only if Junction's `perDeviceActivityTS` setting is on, which is unverified. Watch-only wear cannot qualify a phone-plus-watch total.
- Heart-rate sample presence is available hourly, but a gap does not reliably mean off-wrist. **Rejected as a wear signal.**
- Oura `non_wear_time` is already imported as `non-wear-minutes`, but on Oura's 4 a.m.–4 a.m. activity day.
- Garmin, Fitbit and Samsung have on-device wear sensors, but there is no confirmed Junction field. WHOOP has no daily wear field.
- The engine already converts a `worn-minutes` metric into `wear_days`. The browser reader omits that metric and drops `device_id` and revision (`apps/web/src/lib/health-you/inputs.ts`).

Revised workstream B:

B2. **Oura first (no app change).** If Oura steps use the same 4 a.m.–4 a.m. activity day as `non_wear_time`, publish `worn-minutes` = 1440 − non-wear for each closed Oura day, carried on the same day basis and device identity as the Oura steps. Otherwise skip Oura.

B3. **Apple, as a qualifier rather than minutes.**
- Add `.standHour` to the companion's read resources (next TestFlight build).
- At import, aggregate stood and idle samples per local day and watch into one sparse daily record: the count of occupied hours, an hour mask and the device identity. Never store raw hourly rows.
- Confirm `perDeviceActivityTS` so watch-only steps are available. Without it, Apple stays unknown-wear.
- The scorer may treat a day as **complete wear** (`wear_complete: true`, no `worn_min`) only when occupied waking hours meet a threshold set from validation. Step declines then count only between periods of complete days.

B4. **Validation before the scorer trusts Apple wear.** The owner wears a watch through a scripted day: known put-on and take-off times, a mid-hour removal, and an idle hour without standing. We compare the returned intervals and set the threshold from that. Until this passes, Apple stays on the R22 unknown-wear rule.

B5. **Reader.** Request the wear metric in `inputs.ts` and forward `device_id` and revision. Bump the replica generation 22 → 23. Test matched and unmatched wear, partial days, DST, travel, device changes and revisions.

## Order and deploy

1. Plan review waived by the owner.
2. A1 and B1 run first: they are measurement only and decide A3, A4 and B2.
3. A2 → A3 → A4 → A5 in one research lane, since centering depends on the final slopes. B2–B4 run in a separate murph worktree.
4. Deploy order: Web scorer R23 (read-time, versioned cache), then the Cloudflare runtime with the wear producer and the new replica generation, then iOS if B5 requires it.
5. Rollback: the scorer is read-time and versioned, so reverting the Web revision restores R22. Wear rows are additive and ignored by older readers.

## Risks

- Raising lifestyle multipliers makes questionnaire answers move the age more. Observational diet effects are confounded, and the 25% floor is a policy choice that needs disclosure.
- The calibration study kept every center, so R23 does not recenter. Walking and the raised multipliers still move results: 207 of the 1,071 frozen weekly results changed.
- Linked-mortality follow-up in 2015–18 is short (16 deaths at one year in some cells). Cell-level calibration may need pooled waves and NHANES III.
- Stand-hour wear only resolves to the hour and misses unworn minutes inside an hour. Wear is overstated slightly when the watch is removed briefly.

## ReviewGPT outcomes

The owner waived the plan review on 2026-11-29 after both browser lanes were found signed out of ChatGPT.

## Bug check (Codex c7, 2026-11-29)

The owner asked for a thorough Codex bug check before merging. Outcomes:

R23 port (PR #5485):
- Fixed. A weekly change could name a factor missing from the headline rows, so `views.ts` threw a TypeError and the view crashed. This happened on R22 too, and R23's larger walking response made it likelier. The weekly line now reads only the factor's key and label.
- Fixed. The changelog led with walking, but no wear producer is live, so no member gets that change yet. It also cited nuts, which never score (see below). The entry is now `age-habit-weights` and names only habits that count through member answers.
- Fixed. `reference.py` checked the source version after writing. It now checks before writing anything.
- Fixed. Two inaccurate lines in this plan.
- Deferred to research. Olive oil, yogurt, nuts and sitting require `free_of_cvd_and_cancer`, but no question attests it, so these answers have never scored for members. The fix belongs in the research model (derive it from the serious-disease answer at scoring time), with the menopause question, in the vocabulary round R25.
- Deferred to research (pre-existing, parity-bound): the week can disagree with the sum of its days because one new observation weighs one-fifth; a replaced watch continues the old series because non-Oura step rows carry no device identity; a stale confirmed-wear series can win over current unknown-wear data.

Wear (`codex/age-wear`, e5ef052ed8): held, not merged. Blocking findings:
- A positive provider revision makes routine Oura arrivals look like late corrections, so weekly walking change is always zero.
- The occupied-hours qualifier key `localHourMask` is not a valid slug, so one Apple Watch stand hour aborts the whole Junction import batch.
- The normal Junction pull flattens the watch identity, so occupied hours are never produced.
- Hosted Oura members connect through Junction, whose activity response has no non-wear, so they never reach the new producer.
- Partial Junction windows overwrite earlier hours of the same day.
- Moving to generation 23 before the runtime publishes it makes You unavailable for members without a matching cache.
- Also: manual corrections can become measured Oura data, late imports rewrite historical scores, partial replays erase confirmed wear, account and connection identity do not identify a ring, malformed durations can pair with stale values, and the engine accepts wear from a different revision.
Workstream B needs a redesign around the Junction paths before it ships. The `.standHour` permission (murph-ios #822, merged 0c360f5c) is harmless without it: the existing importer keeps a daily stand-hours sum.


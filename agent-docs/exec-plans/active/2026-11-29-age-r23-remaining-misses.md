# Murph Age R23 through R25 scoring and watch wear

Status: in progress (owner waived the ReviewGPT plan review on 2026-11-29)
Owner ask (2026-11-29): fix every remaining issue in the R22 scorecard.

## R24 decision and web port

R23 shipped in #5485. The server quiz view shipped in #5487. The iOS quiz merged to main in murph-ios #827 after build 132. No TestFlight build includes the quiz yet. The frozen R24 release opens 25 of the 34 habit questions at 20. Passive smoke already starts at 20. The existing age curve reduces the effect at younger ages. The model preserves the previous scoring windows and study ages for disclosure. The final decision and factor inventory are in `work-r24-final/REPORT.md` in the research checkout.

The owner kept living alone at 40, habitual naps at 45 and volunteering at 51 because the answers can mean something different in younger adults. Fried chicken and fried seafood start at 50 for women and require a history consistent with menopause. Non-restorative sleep starts at 60. Natural teeth and chewing change start at 65. These last three use evidence from older groups. Upper limits, coefficients and caps are the same as in R23.

The owner set the mortality tolerance **after seeing the first R24 results**. Broad-panel changes were on the order of 10⁻¹⁰ in Brier and 10⁻⁶ in observed-to-expected mortality (O/E), below the survey sampling uncertainty. Per wave and overall, Brier could rise by 10⁻⁶ and each absolute change in risk or person-time O/E could reach 10⁻⁴. The AUC loss limit stayed at 0.001 overall and at ages 20 to 39 wherever reportable. All 62 reportable gate comparisons passed. Single modern waves had too few young deaths to report. The all-wave young sparse-panel risk O/E change was −0.000112357 (paired 95% interval −0.000270421 to −0.00001114282). The protocol reports that pooled young estimate separately from the O/E gate. See the frozen `r24/PROTOCOL.md`.

All 5,036 newly eligible answer pairs passed the below-source sensitivity envelope. A separate literal test placed 42 of 950 registered contrasts below its minimum magnitude before age 50. The R24 audit changed 141 eligibility assertions for the opened habits (65 form, 64 population and 12 sport checks). R24 missed 84 of 34,930 under those expectations and 225 under the R23 audit. The original frozen suite recorded 312 misses, the historical suite 353, and two inherited unit tests still expected the old ages for nuts and pace. Three fresh synthetic seeds gave the same field results under R23 and R24.

The web port matches all 1,071 frozen histories under the existing parity tolerances. Relative to R23, 79 histories changed beyond the version, including 52 rounded ages. The model import changed only the version in the six main view fixtures. The rollout copy edit subsequently changed three prompt strings in the Lifestyle detail fixture for the member aged 51.2. The other six detail fixtures match R23 byte for byte. The private-view dependency includes the model version for fresh and stale reads.

### Questions an empty profile can answer

The replay uses exact ages. With only a birth year, the quiz waits if the member may still be 19. Each cell gives questions offered / questions where two answers produce different rounded scorer ages. The web replay reads the quiz from `buildViews`, feeds each scored choice through `assessmentInputs` and `adapt`, and compares `score().value` at the same age and date with no other evidence. It includes cigarettes and weekly drinks. A quit date needs a previous answer of former smoker.

| Exact age | Web women | Research women | Web men | Research men |
| ---: | ---: | ---: | ---: | ---: |
| 20 | 28 / 11 | 28 / 13 | 27 / 11 | 27 / 13 |
| 25 | 28 / 12 | 28 / 16 | 27 / 12 | 27 / 15 |
| 30 | 28 / 14 | 28 / 18 | 27 / 14 | 27 / 17 |
| 35 | 28 / 20 | 28 / 24 | 27 / 20 | 27 / 23 |
| 40 | 29 / 22 | 29 / 26 | 28 / 22 | 28 / 25 |
| 50 | 32 / 27 | 32 / 31 | 29 / 25 | 29 / 28 |
| 65 | 36 / 31 | 36 / 35 | 33 / 29 | 33 / 32 |
| 75 | 26 / 21 | 26 / 25 | 23 / 19 | 23 / 22 |

Research assumes each required condition holds. The quiz cannot establish a history free of cardiovascular disease and cancer for olive oil, nuts, sitting or women's yogurt answers. At 20 only olive oil and nuts would cross a tenth with that history. At the other ages all three applicable questions for men and all four for women would. Supplying the assumed conditions to the web scorer reproduces every research cell.

The private You view also checks whether it has enough evidence to show an age. From an empty record, a single published habit leaves the headline building. Smoking and weekly drinks each yield two distinct displayed ages in every row except men at 20, where only weekly drinks does. For those men, only the current-smoking answer yields a smoking estimate within the display range.

### R25 web port complete, 2026-11-30

The local port uses the qualified r25.0 model and all 1,218 frozen histories, including 147 added in R25. Most habits release when a core owner is at its reference or has no charge. Non-reference owners retain the catalog fraction. Daytime sleepiness and table salt keep their original suppression rules. Disease-free eligibility uses the dated diagnosis history and named exclusions. Menopause, sitting, visits and other tobacco use the dated form rules in the [Lifestyle plan](2026-11-29-lifestyle-quiz.md).

The parity checks retain R24’s numerical tolerances and compare the full output. The form suite replays 161 R24 labels across 966 scenarios and checks all 71 dated derivations. Original label strings remain valid, including those on retired questions. Model transitions continue to suppress weekly age-change notices. Deployment is pending.

## R22 starting point

R22 was live at main `85dd6262e3`. It missed 248 of the 35,019 audited synthetic checks.

| Misses | What fails | Root cause found so far |
| ---: | --- | --- |
| 200 | Single-factor contrasts outside the benchmark's literature band (136 too weak, 38 too strong, 26 zero) | (a) **Young-adult transport mismatch.** The scorer's `shrink(age)` is a smooth curve (0.22 at 20, 0.30 at 30, 0.68 at 40, 1 at 55, so 0.49 at 35). The benchmark assumes 0.30 up to 35, 0.70 below 50 and 1 after. 28 of the 38 too-strong misses are at age 35, which this explains on its own, e.g. smoking 4.90 / 0.49 × 0.30 = 3.0, inside [0.77, 3.76]. (b) **Literature shrinkage under the band floor.** Published lifestyle factors carry fixed multipliers (red meat 0.15, sedentary 0.20, gait 0.10, sauna 0.08). The benchmark band is 25–100% of the published CI (10–100% for proxies), plus 0.1 y slack. 108 of 136 too-weak misses are at ages 45–72. There the scorer's transport is 0.79 at 45, 0.89 at 50 and 1 from 55, so (b) is the main cause, with the transport adding to it below 55. (c) **ALT is zero-weight** in the clinical fit. The benchmark expects the North American low-ALT association (Asian cohorts go the other way). (d) **DBP at 30–44** contributes 0. |
| 31 | "Add a typical measurement" moves the age by 0.1–0.7 y | The typical value is the generator's broad-band median, while the scorer centers native markers on the transformed **mean** `mu` (not the median) and BMI on a weighted quantile mix. 11 cases at exactly 80 use a pooled 80+ median (a test artifact, per R18). |
| 11 | Weekly field checks | 5 two-week increases at −0.04 against ≤ −0.05; 5 three-day gaps change the headline by 0.1; 1 steady history with 2 of 4 weeks in band. |
| 6 | Synthetic age/sex centering | Men 65–80 median −2.7 (limit ±1), women 50–64 +1.05, p90 absolute gap 8.1–10.1 at ages 50–80 (limit 7.5). Measured NHANES sparse panels show the same pattern (older men −1.6; midlife women p90 10–11 y, upper decile driven by RDW, smoking and BMI). |

Outside the 248: with **unknown watch wear**, R21 deliberately stopped counting step declines. On the fresh-seed original protocol this missed 221 of 1,152 checks (R20: 116), including 110 real declines. The scorer already accepts measured wear (`wear_days` rows with `worn_min` and `wear_intervals_local_min`, see `apps/web/src/lib/health-you/engine/wear-days.ts`). No producer publishes them yet.

## Principles

1. **Real outcomes arbitrate.** (A1 has now run; see below.) The synthetic benchmark encodes assumptions (transport bands, a 7.5 y spread limit, ±1 y centering). The judge for centering and spread is calibration against NHANES linked mortality (1999–2018 through 2019, plus NHANES III with 30 years of follow-up). Where the outcome data show the model is right and the test is wrong, correct the test with that evidence and report it as a test change, never as a model fix.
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
- The overall level overpredicts deaths (O/E rounded to 0.8 in continuous NHANES, 0.65 in NHANES III). The likely causes are the 2016 national-table reference and healthy exam attendance. Monitor this. It is not a subgroup correction and is out of scope here.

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

**Decision for this branch.** Publish zero measured-wear days. Keep the existing steps, stand-hours and direct Oura non-wear observations. The routes below cannot establish the duration of wear for the device that supplied the selected steps.

| Source | Path and evidence | Decision |
| --- | --- | --- |
| Apple Health | The iOS companion requests activity and Stand Hour, calls the SDK permission API and connects to Junction (`murph-ios` #822, `MurphCompanion/HealthSync/JunctionSyncService.swift:44,65,310,336`). The pinned SDK uploads Apple Stand Hour as a category timeseries. It always reads merged hourly activity statistics and appends device samples only when its backend enables `perDeviceActivityTs`. [SDK category read](https://github.com/cobuildwithus/vital-ios/blob/8fbba4268ad7f75ca94bdeb9f6140943c22a6b32/Sources/VitalHealthKit/HealthKit/HealthKitReads.swift#L336-L345) · [SDK activity read](https://github.com/cobuildwithus/vital-ios/blob/8fbba4268ad7f75ca94bdeb9f6140943c22a6b32/Sources/VitalHealthKit/HealthKit/HealthKitReads.swift#L639-L657) | Keep the ordinary stand-hours sum. A stood or idle observation can occur during a partly worn hour. Merged steps can include the phone. Remove the daily occupancy mask. |
| Hosted Oura | The Oura card opens Junction Link and the Apple card uses the Junction SDK (`packages/device-syncd/src/config/connect-routes.ts:172,250`). The pinned Junction SDK uses `ClientFacingActivity` for both the activity GET and the daily activity webhook payload. It has a step count and no non-wear field. The importer maps the summary (`packages/importers/src/device-providers/junction.ts:387`). | Keep source-attributed steps. There is no wear measurement to pair with them. |
| Direct Oura | The Oura adapter remains registered for explicit snapshot imports (`packages/importers/src/device-providers/defaults.ts:25`). Hosted direct OAuth transport was retired (`ARCHITECTURE.md:8565`). Oura daily activity includes steps, non-wear seconds, a document ID and a timestamp. Ring configurations are separate documents, with no ring key on the activity. [Oura V2 schemas](https://cloud.ouraring.com/v2/docs) | Keep valid non-wear as a provider observation. Remove the account/connection hash, capture-time heuristic and all conversion to measured wear. |
| Other connected sources | The provider-labelled Junction activity summary and timeseries contracts also serve Garmin, Fitbit/Google Health, Samsung and WHOOP. Neither the activity mapping above nor the step and stand-hour mappings at `junction.ts:1908,2093` supply matched on-body duration. | Wear stays unknown. Heart-rate coverage and gaps do not establish when a device was on the body. |

**Shared path.** The Web webhook entrypoint admits queue or inline handling (`apps/web/app/api/device-sync/webhooks/[provider]/route.ts:55,69`). Device-syncd consumes source-attributed inline summaries or performs resource and reconciliation pulls (`packages/device-syncd/src/providers/junction.ts:2418,2999,3315,4451,4704`). On pull, the client flattens each group to provider, source type and opaque source instance (`junction-client.ts:2326`). An instance can also derive from app or connection fields (`packages/importers/src/device-providers/junction-origin.ts:126,218`). The nonempty opaque value alone cannot establish a physical watch. Device-syncd hands the snapshot to its importer (`packages/device-syncd/src/service.ts:954`), which normalizes and delegates to core (`packages/importers/src/device-providers/import-device-provider-snapshot.ts:152,382`). Core reconciles canonical event identities under the vault write lock (`packages/core/src/mutations.ts:5083`). The runtime reads that vault and builds the publication (`packages/assistant-runtime/src/hosted-runtime/browser-vault-replica.ts:227,241`). Query selects the published metric rows (`packages/query/src/browser-replica/source.ts:45`, `packages/query/src/browser-replica/build.ts:105`), and You reads the selected daily series (`apps/web/src/lib/health-you/inputs.ts:78`).

**When Junction enables the switch.** Verify on pull and webhook samples that watch-only steps and Stand Hour carry the same explicit hardware ID. If flattening discards the distinction between a device and an app or connection, derive an opaque device-only key while the raw group is still available and carry it on those samples. The existing daily aggregator already partitions by source type, instance and day (`packages/importers/src/device-providers/junction.ts:4507`). Keep the watch series separate from merged totals. Check a closed local day against known on/off times including idle wear and a mid-hour removal. Enablement alone adds source data. A future validated qualifier belongs at the existing complete-source-day importer boundary and must pair the selected step record with its own day, device, revision and real receipt. Partial windows, ambiguous device identity and unvalidated hours continue to yield unknown wear. The existing scorer accepts independently qualified day evidence.

**Surviving defects and proof.** Keep generation 22 because the published shape and interpretation are the same as main. Exercise uncached You and detail reads with that generation. Exercise hosted and direct Oura through publication, and pass a mixed-revision input through Web. Core reconciliation and the Oura adapter stay as on main: a bug check showed that ordering Oura replays by the activity timestamp silently drops real corrections, and that filtering non-wear shifts fallback IDs of later records. With no wear producer, neither change protects a scored value. Frozen R23's `model/wear_days.py:52,82` and `model/age.py:232` select the latest eligible wear revision for the device/day independently of the steps. Remove the Oura projection that required same-record pairing. Generic step metadata has no trusted wear producer either, so the Web reader drops its inline duration and completeness claims. Enforce abstention at the product input boundary and leave research scoring intact.

## Order and deploy

R23 and the Lifestyle quiz are on main. Both the current and redesigned runtime publish generation 22. Both Web readers accept it in either deployment or rollback order. The held generation 23 was never released. No backfill, cache warm-up, migration or iOS release is required for this redesign.

## Risks

- Raising lifestyle multipliers makes questionnaire answers move the age more. Observational diet effects are confounded, and the 25% floor is a policy choice that needs disclosure.
- The calibration study kept every center, so R23 does not recenter. Walking and the raised multipliers still move results: 207 of the 1,071 frozen weekly results changed.
- Linked-mortality follow-up in 2015–18 is short (16 deaths at one year in some cells). Cell-level calibration may need pooled waves and NHANES III.
- The size of any wear inference error from partially worn hours remains unmeasured. Stand hours have no wear-scoring effect.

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

Wear review of `e5ef052ed8`, with dispositions from Workstream B:

| Finding | Disposition |
| --- | --- |
| 1. Routine Oura records mistaken for corrections | Removed the timestamp-to-revision conversion and the inferred wear row. |
| 2. Grouped Apple Stand Hour aborts the batch | Removed the occupancy event. Main's daily stand-hours sum is unchanged. |
| 3. Pulled Apple samples lack nested hardware identity | Removed the occupancy consumer. The ordinary importer continues to use the flattened origin. |
| 4. Hosted Oura bypasses the direct adapter | Confirmed abstention on the real Junction activity path. The publication test retains steps from both routes. |
| 5. Partial windows replace a daily mask | Removed the mask and its daily event identity. |
| 6. Web rejects the deployed publication | Removed the generation bump. Both uncached You and age detail read generation 22. |
| 7. Manual corrections become measured wear | Removed external-reference-based measurement tagging. Web also ignores unverified inline wear metadata on step rows. |
| 8. Late wear appears in earlier scores | Removed inferred receipt dates and derived wear. Ordinary step history still follows R23. |
| 9. A replay removes confirmed wear and replaces newer observations | Removed inferred confirmation, so no confirmed wear exists to lose. Replay ordering stays as on main, because Oura's activity timestamp is not a revision clock. |
| 10. Account and connection used as ring identity | Removed the hash. Neither field identifies the contributing ring. |
| 11. Malformed non-wear can qualify stale steps or enter the ledger | Removed pairing, and the Web reader ignores non-wear for scoring. The adapter's non-wear mapping stays as on main. |
| 12. Step and wear revisions can differ | The reader ignores the untrusted duration for either revision. Frozen R23 selects revisions independently for separately supplied measurements. Future producers must enforce same-record pairing before adaptation. |

The scored engine and its frozen fixtures match main. The research follow-up is to validate any proposed Apple completeness rule against observed wearing intervals and evaluate independent wear revisions before accepting a new producer.

# Earned time

`openWeek(pin)` requires an explicit version. Settlement can replay an unversioned snapshot with the historical time-2 fields. All releases use the time-2 action catalogue. Each kernel prices one Monday–Sunday week against the frozen r26.2 scorer. Its pin fixes the member's age and model sex, legacy risk gap, blood coverage, panel completeness, eligibility, evidence owners, step wear basis, prior weekly doses, occupied family budgets and exchange-rate setting. The settlement pin also carries the local time zone. The pin builder can get the unrounded risk inputs from `legacyRiskAnchor` and the budgets from `reservedLogs` with the display snapshot and its payable factor keys.

A normalized action carries a canonical occurrence ID, class, dose in the catalog unit, earning and receipt dates, action-date eligibility and the proof fields for its class. Apply actions in commit order. `Week.apply(action)` returns a reason and each valuation’s new credit and paid balance. Each amount is integer seconds in the order `[0, estimate, high]`. Time-2 uses reference credit for comparison. An admitted action can earn zero and still consume its identity or settle its date.

`estimate(plan)` prices a prospective strength or recorded session against the current week. A step-owned ambulatory plan takes the latest verified wrist count and optional cadence samples. A missing prerequisite returns `null`. A verified plateau returns zero seconds. A preview prices the stated dose and a receipt prices the measured dose. They agree for the same qualifying dose and week state. Both use the same daily maxima, family peaks and cumulative rounding.

`settle(pins, operations)` replays one member across weeks. It accepts `["post", monday, action]`, `["withdraw", monday, canonicalId]` and the time-3 operation `["seal", monday, asOfLocalDate]`. It checks canonical IDs, photo reuse and half-open session intervals across all the pins. Receipt order follows input order.

## Time-3 valuations and payment

Qualify once as the real member. Cards, balances and friends use `standard`, valued at age 48, female, with zero risk gap, coverage, panel and reserves. It keeps the member’s known history, owner, wear basis, schedule and program rate. Private detail also carries `personal` and the member’s age/sex `reference`. Historical time-2 receipts keep their original seconds.

Lifting and sauna each release a fraction of their funded seconds per distinct verified date. The denominator comes from the pinned game schedule, then an authenticated schedule on the first admission, then rounded four-week frequency, with a default of three for unknown or zero history. Freeze it even when that first admission funds zero. Keep the schedule or verified-history evidence key in the pin’s optional `schedule_provenance` and bind any first-action override to that action’s proof revision. Each pool releases central and extra upper seconds separately. Other slots pay their full increment immediately. Estimates show today’s payment.

After timely facts have been drained, the first seal on or after local Wednesday (Monday + 9 dates) pays the exact remainder for all three valuations. A repeat seal pays zero. For storage replay, `sealWeek(pin, orderedFacts, asOfLocalDate)` computes the closing receipt from accepted `Time3Fact` records, including any `schedule_days` override. The adapter supplies the trusted local clock and serializes the seal with admissions.

## Evidence boundary

The adapter authenticates the member, original source, local dates, wear, proof revision and provenance flags. It resolves aliases, revisions, deletions and conflicts, binds proof to the occurrence, and attests to photo participation or a complete sleep stream. The route and SRI helpers accept authenticated fixes and classified epochs and return scalar summaries. The kernel cannot infer physical identity from two provider IDs. The persistence adapter owns member locking, final proof and digest checks, and atomic insertion.

## Importing a research round

1. Run `python3 -B apps/web/scripts/health-time/catalog.py "$ROUND/catalog.json"` with the reviewed round directory. The generator preserves the catalog bytes and stable IDs in a versioned file available to the resolver.
2. Select that catalog in the new kernel version. Keep the old version available for outstanding pins. Update proof rules, pricing profiles or settlement where the reviewed release changes them. Import any new scorer parameters through the fingerprint-checked Health You reference generator.
3. Copy the two synthetic JSONL files unchanged from the round's `golden/` directory into the version's test fixtures. Update the expected release inventory and run the colocated tests. Every line must reproduce the entire ordered result, including zero-credit receipts and estimates, with exact equality.

## Web reconciliation

A winning You publication supplies the dated evidence and the pricing anchor to `reconcileTime`. The photo and recording writers invoke it after commit. Every admission checks consent, the expected member sequence, the winning publication and the game and recording sources under lock. The encrypted occurrence stores the qualified slot, normalized dose, canonical date identity, schedule override, source revision and receipt day. The owner read replays current-week receipts for quotes. Only standard seconds leave this route.

### Launch evidence policy

New occurrence receipts store `settlement.state.evidence = "launch-1"`. Replay uses the stored qualified fact and original pin. Existing pins, receipts and payouts keep their original terms.

- A dated, recorded mobility or exercise restriction blocks movement. Unanswered clearance questions allow it. Food eligibility retains its stricter gate. Time-4 and time-5 also check dated pulse restrictions before using zones. The Monday pin fixes the week's owner. A steps-owned week uses wrist totals for ambulatory movement, with ambulatory effort governed by the pinned version.
- A member's credited photo on a joined strength challenge attests to performing the task in force on that day. All strength sources share one earning day.
- An original known wearable can attest to its dated workout type and measured minutes. The slim projection carries provider on qualifying zone-tagged sessions and independently on strength sessions. Unattributed sessions, relays, partials, stopped workouts and assessments cannot supply qualifying evidence. Zone-owned movement also needs the kernel's calibrated zone evidence. Generic sauna records lack traditional-modality proof.
- A sealed first-party run, walk, ride or hike summary attests to the recorder dose. Moving minutes, elapsed duration, distance floor and average speed must fit the catalogue. The earning day comes from the stored local day and the receipt comes from the database save time. Raw fixes, coverage, segment gaps and peak segment speeds are unavailable. Time-3 uses one class/day identity. Time-4 uses authenticated occurrence IDs and checks overlapping intervals.
- Steps and main-sleep duration retain their settled-day and original-stream checks. A vault fact carried by a winning publication can earn until its week seals. Its measurement date supplies the kernel receipt day. The authenticated publication instant orders candidates when the adapter has no finer arrival time.

Stricter proof would need dated clearance and treatment history, complete observed baseline weeks and verified weekly schedules, original instrument and session IDs with revisions, deletion and alias links, and UTC session intervals. For runs and rides it would need native timed fixes with accuracy, pause legs and independent distance. For wrist steps it would need wear masks and nonoverlapping session counts and cadence. For sleep it would need confirmed asleep minutes, true onset and wake times, shift-work and travel status, and classified epochs on a stable offset for the seven-day regularity protocol. Swapping a paid photo removes its old media key from the game entry. Reposting that image can earn again. Preventing reuse across swaps needs an immutable fingerprint per admitted image. Whole-day fibre would need a complete dated food record with measured nutrients and explicit zeros.

A returning member can open the current week and up to two older weeks whose Monday inputs are still reconstructible, starting at the first stored pin. Only a full publication scan can seal a week, after the receipt window closes and timely photos have definitive classifications. The pin averages qualified daily maxima over the preceding four weeks for each observed frequency slot. Each slot needs dated evidence in all four weeks. Seven verified full-wear step dates can establish a zero movement week. Missing coverage uses the scorer default. Photo receipts use the player's frozen game zone and participation interval. Event admission uses the committed source, warm roots, cached task decisions and a 650 ms deadline. Owner cards use exact catalogue titles and up to four distinct normalized cache lookups per refresh.

## Time-5 typed workouts

New weeks snapshot the supported workout providers connected before Monday and the qualified daily step source. The combined lane prices effort against the part already covered by steps. A dated movement restriction blocks movement. Arrhythmia and rate-limiting medication block measured and estimated effort. Unanswered questions permit clearance under launch-1. Earlier weeks replay their stored versions and normalized facts.

A private replica workout carries its structured activity, provider event ID, original source evidence, UTC endpoints and any same-record moving seconds and meters. Device attribution belongs to the workout itself. A connection default, title, elapsed duration, average HR or categorical intensity cannot supply a missing field. Historical summaries without recording provenance retain their former use in existing pins. Replicas republish under generation 24.

| Source | Evidence available for new weeks |
| --- | --- |
| Apple Watch | Junction needs watch hardware and an original Apple Health recording app identifier. A verified typed run with moving time and distance can use pace. HealthKit transport alone cannot attest to the original watch. Per-workout HRR edges and active coverage are unavailable. |
| Garmin | Device-attributed Junction sport and motion can support pace. Five durations or BPM bounds lack the session's verified method, denominator and active coverage. |
| WHOOP | A device-attributed Junction run can earn from moving pace. Native sport and interval identify a potential copy when another recording corroborates them. Native scores and six duration bins do not establish recording provenance, active coverage or contemporaneous settings. |
| Oura | Native workout-HR capture with a structured activity and interval can identify a recorded run. Native duration is elapsed and intensity is categorical. A qualifying Junction ring workout with moving time and distance can earn from pace. |
| Fitbit | A device-attributed Junction run can supply moving time and distance. Active Zone Minutes are weighted and do not establish elapsed minutes in verified zones. |
| Polar | A device-attributed Junction run can supply moving time and distance. Zone durations lack the required active coverage and contemporaneous boundaries or denominator. |
| App recorder | A sealed route summary can identify an occurrence and earn the existing sessions tariff. It lacks the fix and pause evidence for a standalone v2 route-based pace estimate. An independently qualified wearable copy can supply effort. |

The kernel ranks verified HRR, verified percent-of-max HR, measured moving pace, ordinary session and recorded-only evidence in that order. Within a method it chooses the greatest coverage, then stable provider and copy IDs. It keeps the selected copy intact. No current hosted adapter emits measured HR minutes for typed ambulatory workouts. A verified run at or above 4 mph counts its moving time as vigorous. Below that threshold it earns no pace premium. Walking and hiking require measured vigorous minutes for a premium. A combined week prices the winning daily pair against the same curve and history before applying the caps.

The adapter stages revisions until all pinned workout feeds have reported the occurrence or the two-local-date intake window closes. It considers elapsed intervals across local midnight. Every pair in a group must have matching activity and overlap for at least 80% of the longer interval. The ledger reserves the union under its member sequence lock. A later copy cannot replace the selected receipt. The owner sees one run line, including zero-credit runs. Its method records measured HR, estimated pace, session, or recorded-only. Steps keep their daily receipt.

A pace card must specify both planned time and speed. Its quote includes the distance and moving-time assumption. Without an explicit pace, a steps-owned card uses the qualified same-day count with its existing freshness check.

### Deferred step brackets

All v5 pricing cases and the transaction case are exercised. For linked displays the tests put the expected step seconds on the daily line and compare each run's workout, method, provider and M/V. For each suffix `27`, `48` and `68`, the affected v5 IDs are `whoop-typed-no-zones`, `below-floor`, `distance-absent`, `elapsed-only`, `garmin-verified-max`, `junction-verified-max`, `hrr-comparator`, `copies`, `garmin-unknown-zones` and `mixed-run` followed by a hyphen and the suffix. In `preview-and-settle` the live card quotes effort, and verified daily steps supply the remaining seconds. The linked run/step display and advance bracket quote are deferred.

For the inherited v4 corpus, bracket-only forecasts and linked displays occur in `equal-steps-from-zero`, `default-cadence-from-zero`, `watch`, `vigorous`, `no-hr`, `late-bracket`, `moderate-only` and `two-runs` for each of the three profile ages. Financial admissions, seals and the transaction vector remain covered.

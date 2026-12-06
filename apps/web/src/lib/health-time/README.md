# Earned time

`openWeek(pin)` requires an explicit version. All releases use the time-2 action catalogue. Each kernel prices one Monday–Sunday week against the frozen r26.2 scorer. Its pin fixes the member's age and model sex, legacy risk gap, blood coverage, panel completeness, eligibility, evidence owners, step wear basis, prior weekly doses, occupied family budgets and exchange-rate setting. The settlement pin also carries the local time zone. The pin builder can get the unrounded risk inputs from `legacyRiskAnchor` and the budgets from `reservedLogs` with the display snapshot and its payable factor keys.

A normalized action carries a canonical occurrence ID, class, dose in the catalog unit, earning and receipt dates, action-date eligibility and the proof fields for its class. Apply actions in commit order. `Week.apply(action)` returns a reason and each valuation’s new credit and paid balance. Each amount is integer seconds in the order `[0, estimate, high]`. Time-2 uses reference credit for comparison. An admitted action can earn zero and still consume its identity or settle its date.

`estimate(plan)` prices a prospective strength or recorded session against the current week. A step-owned ambulatory plan takes the latest verified wrist count and optional cadence samples. A missing prerequisite returns `null`. A verified plateau returns zero seconds. A preview prices the stated dose and a receipt prices the measured dose. They agree for the same qualifying dose and week state. Both use the same daily maxima, family peaks and cumulative rounding.

## Wave 2 additions

`POST /api/game/v1/health/time/quote` accepts a task with optional game terms, such as `{"text":"pullups","schedule":{"count":2},"lengthDays":5}`, and returns `{"amount":720}` or `{"amount":null}`. A positive amount is standard seconds for one completion today, priced by the live card estimator on the member’s current week. The schedule and duration follow the game creation rules, including the seven-day default when duration is omitted. A length alone leaves the quote on the text-only path. A strength task counts as one strength day. Without a schedule, its first estimate needs a weekly frequency already fixed for the member. Running needs a dose in minutes. A missing priceable plan, current open pin, clearance or positive price yields null. An unavailable decision, including a timeout or exhausted daily budget, yields null. The route shares the balance’s private-health checks and disabled 404. Setup and invite quotes share a limit of 60 requests per minute per member. At the limit, setup returns 429 and the invite opens without a price.

New task words go to the resolver only. A cache miss can spend one of the member’s 30 daily decisions with a three-second provider timeout. Only the versioned lookup hash, catalogue version, class, unit and dose go into the decision cache.

An open, signed-in game invite preview can include `{"yourTime":{"amount":720}}`. It prices the viewer’s task on the viewer’s pin with the invite’s schedule. The preview omits `yourTime` for signed-out readers and whenever there is no positive authorized quote.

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

- A dated, recorded mobility or exercise restriction blocks movement. Unanswered clearance questions allow it. Food eligibility retains its stricter gate. Time-5 also checks dated pulse restrictions before using zones. The Monday pin fixes the week's owner. A steps-owned week uses wrist totals for ambulatory movement, with ambulatory effort governed by the pinned version.
- A member's credited photo on a joined strength challenge attests to performing the task in force on that day. All strength sources share one earning day.
- In time-3 an original known wearable can attest to its dated workout type and measured minutes. The slim projection carries provider on qualifying zone-tagged sessions and independently on strength sessions. Unattributed sessions, relays, partials, stopped workouts and assessments cannot supply qualifying evidence. Zone-owned movement also needs the kernel's calibrated zone evidence. Generic sauna records lack traditional-modality proof.
- A sealed first-party run, walk, ride or hike summary attests to the recorder dose. Moving minutes, elapsed duration, distance floor and average speed must fit the catalogue. Time-3 uses the stored local day. Time-5 assigns both device and recorder starts using the adjacent pin cutoffs. The database save time establishes recorder arrival. Raw fixes, coverage, segment gaps and peak segment speeds are unavailable. Time-3 uses one class/day identity. Time-5 uses authenticated occurrence IDs and checks overlapping intervals.
- Steps and main-sleep duration retain their settled-day and original-stream checks. A vault fact carried by a winning publication can earn until its week seals. Its measurement date supplies the kernel receipt day. The authenticated publication instant orders candidates when the adapter has no finer arrival time.

Stricter proof would need dated clearance and treatment history, complete observed baseline weeks and verified weekly schedules, original instrument and session IDs with revisions, deletion and alias links, and UTC session intervals. For runs and rides it would need native timed fixes with accuracy, pause legs and independent distance. For wrist steps it would need wear masks and nonoverlapping session counts and cadence. For sleep it would need confirmed asleep minutes, true onset and wake times, shift-work and travel status, and classified epochs on a stable offset for the seven-day regularity protocol. Swapping a paid photo removes its old media key from the game entry. Reposting that image can earn again. Preventing reuse across swaps needs an immutable fingerprint per admitted image. Whole-day fibre would need a complete dated food record with measured nutrients and explicit zeros.

A returning member can open the current week and up to two older weeks whose Monday inputs are still reconstructible, starting at the first stored pin. Only a full publication scan can seal a week, after the receipt window closes and timely photos have definitive classifications. The pin averages qualified daily maxima over the preceding four weeks for each observed frequency slot. Each slot needs dated evidence in all four weeks. Seven verified full-wear step dates can establish a zero movement week. Missing coverage uses the scorer default. Photo receipts use the player's frozen game zone and participation interval. Event admission uses the committed source, warm roots, cached task decisions and a 650 ms deadline. Owner cards use exact catalogue titles and up to four distinct normalized cache lookups per refresh.

## Time-5 typed workouts

New weeks pin the movement lane from baseline evidence. A step-owned week keeps the sessions tariff for eligible non-ambulatory workouts. A separately pinned pace-capable provider can add a typed run premium above the part already covered by steps. A dated movement restriction blocks movement. Arrhythmia and rate-limiting medication block measured and estimated effort. Unanswered questions permit clearance under launch-1. Earlier weeks replay their stored versions and normalized facts.

A private replica workout carries its structured activity, provider event ID, its recording provenance, UTC endpoints and any same-record moving milliseconds and meters. Device attribution belongs to the workout itself. A connection default, title, average HR or categorical intensity cannot establish hardware attribution. A later delivery can establish missing recording evidence. An explicit edit, manual entry, partial record, deletion or change to a non-hardware source permanently revokes that workout’s attestation. An unchanged public re-import retains the stored device attestation. Repeating that import adds no event revision. Historical pins replay their admitted facts. Generation 23 readers accept the optional workout attributes. Once a time-5 pin exists, roll forward with a server that can replay time-5.

| Source | Evidence available for new weeks |
| --- | --- |
| Apple Watch | Junction needs watch hardware and an original Apple Health recording app identifier. A verified typed run with moving time and distance can use pace. HealthKit transport alone cannot attest to the original watch. Per-workout HRR edges and active coverage are unavailable. |
| Garmin | Device-attributed Junction sport and motion can support pace. Five durations or BPM bounds lack the session's verified method, denominator and active coverage. |
| WHOOP | Junction typed runs with distance can earn from pace. Native WHOOP workouts can corroborate another recording. |
| Oura | Native workout-HR capture with a structured activity and interval can identify a recorded run. Native duration is elapsed and intensity is categorical. A qualifying Junction ring workout with moving time and distance can earn from pace. |
| Fitbit | Junction Fitbit and Google Health typed runs with distance can earn from pace. Active Zone Minutes are weighted and do not establish elapsed minutes in verified zones. |
| Polar | Junction’s workout-specific device ID can establish Polar hardware even when the source type is unknown. Verified moving time and distance can support pace. Zone durations lack the required active coverage and contemporaneous boundaries or denominator. |
| App recorder | A qualified GPS run can earn the same 4 mph premium on a step-owned week that pins the app recorder for pace. Its sealed route supplies distance and required moving seconds. |

Time accepts the provider’s run label for WHOOP and Fitbit. Hand-logged or relabelled runs can therefore earn pace credit unless the payload explicitly disqualifies them. When moving time is absent, these runs use the full elapsed interval. An unusable moving-time field earns zero pace credit. A Fitbit or Google Health run explicitly flagged as manual can only corroborate another copy on a pin that admits Fitbit pace. Earlier pins keep its recorded-only admission, and other sports keep their existing tariffs.

On expanded pins, a run that meets the 4 mph floor uses the same moving minutes for pace and for the sessions tariff, whichever trusted source records it. The first eligible copy settles immediately under its own proof. Measured-zone precedence across copies is deferred until a hosted feed supplies verified zones. No current hosted adapter emits measured HR minutes for typed ambulatory workouts. A verified run at or above 4 mph counts its moving time as vigorous. Below that threshold it earns no pace premium. Walking and hiking require measured vigorous minutes for a premium. A combined week prices the winning daily pair against the same curve and history before applying the caps.

A provider workout ID is assumed unique within its account. Two watches on the same connection reporting that ID describe one workout. The authenticated connection and provider scope revisions when the workout omits its connection ID. The first canonical external reference identifies the copy across revisions. A corrected interval reserves its new location for the same owner, including when another provider reports it later.

Each week starts at local Monday midnight in its pin's zone and ends at the next pin's start. During travel, any extra hours before that cutoff belong to the earlier Sunday. Clearance and settlement use that earning day.

The week seal closes financial admission. An open week can admit a workout on refresh regardless of its publication date. The earliest admitted copy fixes the earning day and its clearance. An undated restriction covers all earlier dates until its resolution or stop. The member ledger reserves intervals for all timed workout classes across midnight. A later copy overlapping each reserved copy by at least 80% of the longer interval gets a sealed alias under its own ID, including after the earning week seals. Any other intersecting interval is withheld. The owner sees one run line, including zero-credit runs. Its method records measured HR, estimated pace, session, or recorded-only. Steps keep their daily receipt.

On the owner Time route, a paid run entry carries `runId` only when its matching line appears in `runLines`. On the health feed, a viewer’s own phone-recorded post carries `time: { amount }` when the settled workout earned positive standard seconds. Recordings from weeks pinned to time-3 use the legacy class/day key and have no feed amount. A recorder alias uses the original occurrence’s payment. Other viewers receive no amount.

A pace card must specify both planned time and speed. Its quote includes the distance and moving-time assumption. Without an explicit pace, a steps-owned card uses the qualified same-day count with its existing freshness check.

### Rollout boundary

Deploy Web first and the runtime immediately afterward. Expanded pins first open for the following week and seal on day nine. Expect the runtime to refresh eligible run evidence within a day of deployment. When the pin admits the provider for pace, an old-runtime reported run can only corroborate an existing workout. Its refreshed copy can settle until the week seals.

New Web writes version 4 week-pin receipts. Older Web skips those receipts and can still open weeks under its own rules. During Vercel’s rollout, an old writer can route a Monday run to an adjacent version 3 Sunday in another zone and reserve it at zero. This accepted window lasts from the first version 4 write until the last old Web writer drains. Earlier pins keep their provider sets and the original null moving time for reported runs excluded from pace. Web reads recorder summaries directly from its database.

The final time-3 Sunday receipt has no reservation interval. A run crossing midnight at the first time-5 Monday can earn once in each week when the recorder and a device report separate copies. At that one-time transition, a single phone recording can also earn twice if its stored profile-zone date is Sunday and the new pin assigns its start to Monday.

### Deferred research vectors

The suite uses the original research expectations. The measured-winner vectors `copies-27`, `copies-48`, `copies-68` and `three-feeds-late-alias-and-retry` are deferred. Separate admission tests exercise immediate payment, late aliases and corrections across pins. For each suffix `27`, `48` and `68`, the affected v5 IDs are `whoop-typed-no-zones`, `below-floor`, `distance-absent`, `elapsed-only`, `garmin-verified-max`, `junction-verified-max`, `hrr-comparator`, `copies`, `garmin-unknown-zones` and `mixed-run` followed by a hyphen and the suffix. In `preview-and-settle` the live card quotes effort, and verified daily steps supply the remaining seconds. The linked run/step display and advance bracket quote are deferred.

Provider HR layouts and split pace are deferred for these complete vectors: `garmin-verified-max-27`, `garmin-verified-max-48`, `garmin-verified-max-68`, `junction-verified-max-27`, `junction-verified-max-48`, `junction-verified-max-68`, `hrr-comparator-27`, `hrr-comparator-48`, `hrr-comparator-68`, `typed-hike-measured-27`, `typed-hike-measured-48`, `typed-hike-measured-68`, `mixed-run-27`, `mixed-run-48`, `mixed-run-68`.

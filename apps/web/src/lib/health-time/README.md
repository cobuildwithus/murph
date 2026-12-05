# Earned time

`openWeek(pin)` requires an explicit version. Settlement can replay an unversioned snapshot with the historical time-2 fields. Both releases use the time-2 action catalogue. Each kernel prices one Monday–Sunday week against the frozen r26.2 scorer. Its pin fixes the member's age and model sex, legacy risk gap, blood coverage, panel completeness, eligibility, evidence owners, step wear basis, prior weekly doses, occupied family budgets and exchange-rate setting. The settlement pin also carries the local time zone. The pin builder can get the unrounded risk inputs from `legacyRiskAnchor` and the budgets from `reservedLogs` with the display snapshot and its payable factor keys.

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

- A dated, recorded mobility or exercise restriction blocks movement. Unanswered clearance questions allow it. Heart-rate-zone and food eligibility retain their stricter gates. The Monday pin fixes the week's owner. A steps-owned week uses wrist totals for ambulatory movement, so its runs and walks cannot earn separate session credit.
- A member's credited photo on a joined strength challenge attests to performing the task in force on that day. All strength sources share one earning day.
- An original known wearable can attest to its dated workout type and measured minutes. The slim projection carries provider on qualifying zone-tagged sessions and independently on strength sessions. Unattributed sessions, relays, partials, stopped workouts and assessments cannot supply qualifying evidence. Zone-owned movement also needs the kernel's calibrated zone evidence. Generic sauna records lack traditional-modality proof.
- A sealed first-party run, walk, ride or hike summary attests to the recorder dose. Moving minutes, elapsed duration, distance floor and average speed must fit the catalogue. The earning day comes from the stored local day and the receipt comes from the database save time. Raw fixes, coverage, segment gaps and peak segment speeds are unavailable. A watch and a recorder share the same class/day identity.
- Steps and main-sleep duration retain their settled-day and original-stream checks. Vault publication time provides an upper bound on when the source saw the record. A reading published after its receipt window needs a revision-specific source arrival time to establish timely receipt.

Stricter proof would need dated clearance and treatment history, complete observed baseline weeks and verified weekly schedules, original instrument and session IDs with revisions, deletion and alias links, and UTC session intervals. For runs and rides it would need native timed fixes with accuracy, pause legs and independent distance. For wrist steps it would need wear masks and nonoverlapping session counts and cadence. For sleep it would need confirmed asleep minutes, true onset and wake times, shift-work and travel status, and classified epochs on a stable offset for the seven-day regularity protocol. Cross-source photo verification would need capture and reuse provenance. Whole-day fibre would need a complete dated food record with measured nutrients and explicit zeros.

A returning member can open the current week and up to two older weeks whose Monday inputs are still reconstructible, starting at the first stored pin. A closed receipt window can be sealed by an event when the current publication rules out additional timely vault totals. If that publication could still contain a timely total, the reconcile with its inputs finishes the week. The scorer's reference history applies until complete prior coverage is known. Photo posts and owner reads use the resolver cache and exact catalog titles. A publication with inputs can resolve a cache miss.

# Earned time, time-2

A `Week` prices one Monday–Sunday week against the frozen r26.2 scorer. Its pin fixes the member's age and model sex, legacy risk gap, blood coverage, panel completeness, eligibility, evidence owners, step wear basis, prior weekly doses, occupied family budgets and exchange-rate setting. The settlement pin also carries the local time zone. The pin builder can get the unrounded risk inputs from `legacyRiskAnchor` and the budgets from `reservedLogs` with the display snapshot and its payable factor keys.

A normalized action carries a canonical occurrence ID, class, dose in the catalog unit, earning and receipt dates, action-date eligibility and the proof fields for its class. Apply actions in commit order. `Week.apply(action)` returns a reason and both modes' new credit and running balance. Each amount is integer seconds in the order `[0, estimate, high]`. Reference credit is the comparison amount. Personal credit is private. An admitted action can earn zero and still consume its identity or settle its date.

`Week.estimate(plan)` prices a prospective strength or recorded session against the current week. A step-owned ambulatory plan takes the latest verified wrist count and optional cadence samples. A missing prerequisite returns `null`; a verified plateau returns zero seconds. Both estimates and settlement use the same daily maxima, family peaks and cumulative rounding.

`settle(pins, operations)` replays one member across weeks. Each operation is either `["post", monday, action]` or `["withdraw", monday, canonicalId]`. It checks canonical IDs, photo reuse and half-open session intervals across all the pins. Receipt order follows input order.

## Evidence boundary

The adapter authenticates the member, original source, local dates, wear, proof revision and provenance flags. It resolves aliases, revisions, deletions and conflicts, binds proof to the occurrence, and attests to photo participation or a complete sleep stream. The route and SRI helpers accept authenticated fixes and classified epochs and return scalar summaries. The kernel cannot infer physical identity from two provider IDs. The persistence adapter owns member locking, final proof and digest checks, and atomic insertion.

## Importing a research round

1. Run `python3 -B apps/web/scripts/health-time/catalog.py "$ROUND/catalog.json"` with the reviewed round directory. The generator preserves the catalog bytes and stable IDs in a versioned file available to the resolver.
2. Select that catalog in the new kernel version. Keep the old version available for outstanding pins. Update proof rules, pricing profiles or settlement where the reviewed release changes them. Import any new scorer parameters through the fingerprint-checked Health You reference generator.
3. Copy the two synthetic JSONL files unchanged from the round's `golden/` directory into the version's test fixtures. Update the expected release inventory and run the colocated tests. Every line must reproduce the entire ordered result, including zero-credit receipts and estimates, with exact equality.

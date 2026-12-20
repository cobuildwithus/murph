# Keep Junction history moving past invalid distance samples

Status: completed
Created: 2026-12-19
Updated: 2026-12-19

## Product UX patch

- Outcome — import the usable parts of a workout and let later workouts arrive.
- Reaches — Junction stream pulls from both history and individual resource jobs.
- Proof — compare sparse and invalid distance samples and follow both job paths to snapshot import.

## Scope and safeguards

- Reuse the monotonic distance filter. Preserve the time axis and independent metrics.
- Avoid inferred zeroes and negative splits. Keep malformed numbers, timestamp order, limits, source admission and stored feature validation under their existing checks.
- Preserve the scheduled reconcile and historical recovery owners. Keep the operational monitors intact.

## Verification

1. Three synthetic regressions failed in the reducer and both provider paths before the change.
2. Ready — all 471 focused tests, both package typechecks, complexity and scenario integrity passed.
3. Check the release through runner smoke and bounded device queue diagnostics.
Completed: 2026-12-19

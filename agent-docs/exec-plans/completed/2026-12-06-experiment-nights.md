# Nightly readings on experiment cards

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

Use the saved experiment outcome to show each observed night in the Before and
During groups. Send the newest 30 readings per group in observation order.
Keep the existing full-window means, sharing eligibility and hidden variant.

Exercise the vault-to-card path with converted units, missing nights and a
long window. Check the frozen original, hidden selection and legacy mean-only
payload. Run the Health wins and experiment query suites and Web typecheck.
Give the native app lane a wire example and fallback behavior.

## Verification

The synthetic vault fixture converts hourly sleep observations to minutes and
retains the full baseline mean after truncation. The legacy golden card still
decodes. The original and hidden selections round-trip through the frozen card
reader. An anchor outside a displayed window leaves that series with its mean.

Server payload ready for native rendering. The app contract records the ordered
numeric array, the cap and the mean-only fallback. This server change adds
chart data for the app release and has no independent display change.

The Health wins suite passed 582 tests. With the PostgreSQL suites enabled,
125 database tests passed. The independent feed index-scan row assertion
failed identically on the unmodified base and candidate. The experiment and
replica query suites passed 167 tests. Web typecheck and focused lint passed.
Completed: 2026-12-06

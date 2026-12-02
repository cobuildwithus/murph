# Honor clinical enrichment retry deadlines

Status: completed
Created: 2026-12-02
Updated: 2026-12-02

## Scope

A restored enrichment job can advertise a retry that has already elapsed while waiting for extraction. An apply that throws can also keep the short retry indefinitely. Preserve the durable job, foreground admission and the existing per-member start budget.

## Decisions

- Use a future job deadline when one exists. A cache wait whose deadline has passed starts a fresh wait. An interrupted drain stays due.
- Apply the mailbox's existing age and attempt thresholds to thrown enrichment errors. Preserve successful yields and independent ready jobs.
- Record the bounded failure classification and attempt count without clinical payloads or exception text.

## Verification

Both deadline regressions failed before the fix. A cold snapshot replay retained the failed job and its attempt count through a foreground recheck, then published its retry deadline. All 270 tests passed across the clinical flow, durable wake, retrieval yield, checkpoint and system mailbox notification suites. The assistant-runtime typecheck and documentation drift check passed. Production recovery requires a runner release and observation.
Completed: 2026-12-02

# Advance queued clinical imports during hosted processing

Status: completed
Created: 2026-12-01
Updated: 2026-12-01

## Goal

Let a warm workspace start an eligible clinical import as soon as its queue permits. Preserve foreground priority, ordered admission, exclusive retrieval claims and checkpoint-before-publication ordering.

## Decisions

- Reuse the bounded system prefetch to admit clinical request pointers. If another item gates the page, advance the existing checkpoint deadline.
- Key retrieval ordering by run and let the existing worker claim the next eligible job after completion. The route still permits one active retrieval.
- Treat an internal progress notification as a reason to reevaluate local work. Only notifications that may carry input can interrupt an idle checkpoint.
- Exercise the runtime with synthetic mailbox items, worker progress and coalesced member input.

## Verification

- Reproduced late admission and redundant snapshots before the change.
- Verified retrieval starts before an idle checkpoint, same-run generations stay ordered, mixed pages publish before import, and coalesced foreground input preempts a snapshot.
- Passed 497 tests across the runtime checkpoint, queue, foreground, recovery and clinical retrieval suites.
- Passed the assistant-runtime typecheck, changelog generation and archive tests, documentation drift checks and the complexity guard.
Completed: 2026-12-01

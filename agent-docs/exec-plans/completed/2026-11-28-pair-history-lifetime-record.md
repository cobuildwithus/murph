# Lifetime results for a pair

Status: completed

## Outcome

The pair history response supplies a lifetime win, loss and tie count so the app can show the record beside the first month heading. The existing record describes the returned recap cards.

## Implementation

Apply the existing settled-pair membership, block and audience filters before counting older rounds. Use only the frozen scores for those rounds. Return a single count per outcome and continue hydrating the most recent fifty recaps. The native client can omit the label when talking to an older server.

## Verification

The PostgreSQL regression checks 54 settled rounds from both perspectives, including wins, losses, a perfect round, equal scores and the fifty-card limit. The hosted-web typecheck passed. The PR tracks exact-head CI and review.
Updated: 2026-11-28
Completed: 2026-11-28

# Bound Verify spend before SMS delivery

Status: completed
Created: 2026-12-23
Updated: 2026-12-23

## Goal

Bound estimated SMS costs before contacting Verify even if clients rotate
addresses and destinations. Preserve email delivery and existing challenges.

## Success criteria

- All SMS requests share a rolling spending allowance across web replicas.
- Parallel requests cannot overdraw the last available reservation.
- Requests rejected locally preserve any usable code. Ambiguous sends count.

## Scope

- SMS admission, its tests and the authentication operations guide.
- No new provider credentials, invoice accounting or database schema.

## Constraints

Keep provider work outside transactions. Persist no contacts in the budget.

## Risks and mitigations

1. Prices and message length vary. Use conservative integer reservations,
   explain the estimates and keep the existing burst protections.
2. A single public channel could consume all headroom. Limit each separately.

## Outcome

Sign-in and authenticated phone changes now reserve estimated spend in one
encrypted row. Local calling-code exclusions leave the budget available to
eligible destinations. A single shared prefix can cover different markets,
so only full-prefix exclusions belong in application configuration.

## Decisions

Use database time after the shared lock. Keep the same challenge transaction
and age out each reservation independently. Provider timeouts remain charged
against admission. Verify keeps final control of destination permissions.

## Verification

- Focused authentication and edge tests passed, including rolling expiration,
  local exclusions and malformed budget data.
- Local PostgreSQL tests passed with synthetic delivery, including contention
  for the last reservation, pending codes and independent email delivery.
- Web typecheck and complexity checks passed. Documentation gardening passed.
  Hygiene reported only unrelated active plans beyond the age limit.
Completed: 2026-12-23

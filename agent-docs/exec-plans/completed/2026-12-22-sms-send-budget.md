# Bound SMS verification sends

Status: completed
Created: 2026-12-22
Updated: 2026-12-22

## Goal

Bound paid SMS requests across all sign-in and phone-linking routes.

## Implementation and proof

Reserve shared short and daily windows in the existing atomic authentication
limiter before creating a challenge. Keep pending codes usable when admission
is denied. Exercise each exhausted window and the SMS transport tests. Verify
email sign-in and existing-code checks stay independent of SMS send capacity.
Use the Verify service destination and fraud policies on every send. Assert the
complete start-request parameters in the provider contract test.

Completed: 2026-12-22

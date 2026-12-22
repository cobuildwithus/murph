# Preserve SMS capacity across sign-in channels

Status: completed
Created: 2026-12-22
Updated: 2026-12-22

## Goal

Prevent a public sign-in route from exhausting all SMS capacity. Preserve
existing challenges and paid-send capacity when delivery is unconfigured.

## Implementation and proof

Use the server-selected transport to reserve a smaller share before shared
send limits. Keep authenticated phone changes under the common ceiling.
Check configuration only on the SMS send path. Exercise concurrent sends
across transports, missing configuration, existing code checks and email
delivery. No provider settings, persisted record formats or client changes.
Completed: 2026-12-22

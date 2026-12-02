# Skip game reminders already covered by a post alert

Status: completed
Created: 2026-12-02
Updated: 2026-12-02

## Outcome

An immediate game post alert covers that game in the recipient's scheduled reminder for the same game day. Other due games and fallback after a known delivery failure stay eligible.

## Implementation

- Derive current and legacy receipt keys from the post sender's existing game, recipient and frozen seat timezone.
- Filter each bounded page of reminder subjects against those receipts. Repeat the same projection at delivery before opening task words or choosing a game destination.
- Keep the existing scheduled slot claim and immediate milestone delivery owners.

## Verification

Exercise single and combined reminders, a receipt added between claim and delivery, the local day boundary and known failure fallback in PostgreSQL. Run the Web typecheck, existing post alert tests, PR CI and final ReviewGPT.
Completed: 2026-12-02

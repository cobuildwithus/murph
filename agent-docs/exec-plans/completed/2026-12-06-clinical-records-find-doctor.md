# Find a records portal from chat

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

## Goal

Help a member who cannot name a doctor or hospital recognize it in private chat, then text a link that opens the app's Find on that place. The member chooses whether to connect.

## Decisions

- A separate read-only tool, `murph.search_clinical_records_directory`, instead of an argument on the connect-link tool. The connect link issues a single-use member-bound claim with its own replay and per-turn rules; the search returns durable public links and replays safely. Each tool keeps one rule. It is offered exactly when the connect link is.
- The tool runs the app's own Find search (`searchCompanionProviders`), so names, grouping, vendors and doctor matches cannot drift.
- Companion `providers/search` takes an optional `providerId`. A current id returns only its grouped row, searched by its own name among its registrations so rank and the result cap cannot hide it; any other id leaves `query` to search. The app sends one request.
- With no app, `/connect/medical-records` redirects to the existing `/records/connect?launch=clinical-records` launcher. No new web UI.

## Proof

Web, Cloudflare port, runtime wiring, engine tool and planning suites cover name, city and ZIP search, doctors with and without a portal, link encoding, the pinned row and stale-id fallback, the app round trip, the no-app redirect and group exclusion. Affected typechecks and instruction budgets pass.
Completed: 2026-12-06

# Find a records portal from chat

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

## Goal

Help a member who cannot name a doctor or hospital recognize it in private chat, then text a link that opens the app's Find on that place. The member chooses whether to connect.

## Decisions

- A separate read-only tool, `murph.search_clinical_records_directory`, instead of an argument on the connect-link tool. The connect link issues a single-use member-bound claim with its own replay and per-turn rules; the search returns durable public links and replays safely. Each tool keeps one rule. The search rides on the connect-link context tool, so it is offered exactly when the connect link is and can always run when offered.
- The tool runs the app's own Find search (`searchCompanionProviders`), so names, grouping, vendors and doctor matches cannot drift. A doctor gets a hospital and its link only from a high-confidence portal match, as the app's own sure wording does. Places already connected are not marked, to keep the output small.
- The link is `https://www.withmurph.ai/connect/medical-records?provider=<id>`. The owner wanted a link preview that names the place, and a fragment never reaches the server, so the public directory id moved into the query and the name left the link.
- Companion `providers/search` takes an optional `providerId`, and an absent `query` is empty. A current id returns only its grouped row, searched by its own name among its registrations so rank and the result cap cannot hide it. Any other id returns nothing: the app opens a place on a single row, so a nearby list in a town with one place would open the wrong one, and plain Find is the honest fallback.
- A static `/connect/medical-records` page serves the preview. A metadata image file never sees the query, so the image is a route, `card?provider=<id>`. The card is laid out in one component on the shared `MurphHeroOg` frame, as the approved design draws it, and the route and the `/screenshots/health` study both render it. The preview names the place as Murph texts it, and any other card address redirects to the card's one address. In a browser the page offers the iPhone app and the website's records launcher. No new records UI.
- Until the iOS build that reads `provider` ships, Murph words it as a link to connect that place, not one that opens the place.

## Proof

Web, Cloudflare port, runtime wiring, engine tool and planning suites cover name, city and ZIP search, doctors with a sure portal and with only a possible one, the link, the pinned row and the empty result for a stale id, the app round trip, the preview title and card for a known and an unknown place, the card redirect, the no-app page and group exclusion. Affected typechecks and instruction budgets pass.
Completed: 2026-12-06

# Ops: paint a member's unpainted run posts

Status: completed
Created: 2026-12-03
Updated: 2026-12-03

## Goal

- Let an operator start the run painting job (`2026-12-03-run-paintings.md`) for a member's run posts that have none: posts made before paintings were per post, or whose painting failed.

## Why

- Paintings are made once, right after a new post. The owner asked for their two run posts from before the change to be painted. The painting is sealed under the author's key and needs the production image and map providers, so it can only run in production. Local agents never hold those secrets.

## Design

- `unpaintedRunPosts(memberId)` in `health-wins/painting.ts`:
  - takes the member's five newest live recorded posts with no painting;
  - opens their cards and keeps those that still carry a route map, with the card's frozen paths and frame. The app crops the painting by that frame, so the job must paint the same frame.
- `POST /api/ops/run-paintings {memberId}`:
  - access: Ops-authenticated and same-origin, like the other Ops actions;
  - schedules `paintRunPost` for each post in `after()` and answers `{posts}`.
- `paintRunPost` is unchanged, so each post gets the same checks:
  - flag, route recording, author access and consent, route card still present;
  - the five-per-UTC-day limit by the post's creation day;
  - two charged attempts from the shared allowance;
  - a conditional store.
- No UI. Ops routes without a page already exist (`linq-rehome`, `app-review-member`). The operator calls it from a signed-in Ops page.
- No new state, schema or authority: the Ops allowlist owns access, and the painting job owns everything after.

## Verification

- PostgreSQL case:
  - two older run posts are painted;
  - a post whose map was removed is skipped, and an already painted post keeps its painting;
  - a second call starts nothing, and another member starts nothing;
  - extra fields or a bad id get 400.
- Typecheck, oxlint, complexity diff.
- After deploy: run it for the owner's member id and confirm both posts hold a painting (read-only `painting_encrypted IS NOT NULL`).

## Decisions

- Plan review: not required (owner 2026-12-03: plan reviews only for really big plans).
Completed: 2026-12-03

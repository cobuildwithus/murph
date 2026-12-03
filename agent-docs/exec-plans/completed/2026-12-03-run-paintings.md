# Run paintings: one picture per run post, route painted in

Status: completed
Created: 2026-12-03
Updated: 2026-12-03

## Goal

- A new run, walk, ride or hike post with a route card gets a painting with its route already in the picture. Until that painting is ready, or if it can't be made, the app shows the native map it shows today.
- Replace the shared area paintings with paintings made per post. Shared area paintings meant tile frames, HMAC area keys, refundable shared claims, a per-member area budget table, a coast check and app-side line compositing. All of that goes.

## Why

- An owner post's area painting was rejected as `drifted` and never retried. Offline tests on that area, with the same prompt and model, scored 4 more paintings at 0.889 to 0.924 against the 0.88 bar.
- Inland, the coast check's water mask is mostly asphalt, roofs and tree shadows. Mirrored, upside-down and 320 m-shifted paintings scored the same as correct ones, so it can't detect misalignment there.
- The prompt came from the 50 km+ coastal journey maps (#5195). It turns a flat suburb into mountains and sometimes paints a freeway as a river.
- The image model can draw the route itself. We drew the route on the satellite input and asked the model to keep it. In 4 of 4 tries, the true route laid over the result stayed inside the painted line, including corners and the tail. A painting with the route baked in has nothing left to align.

## Success criteria

- A new route post with `MURPH_HEALTH_PAINTED_RUNS=true` and route capability stores a sealed painting within about 30 s of posting. Feed, profile and single-post reads then carry `chart.painting` on that route card. The app shows the painting with no line drawn over it.
- Without a stored painting, reads carry `painting` only during the post's first five minutes (while it is being made), and the app shows the native map with its line until the image loads.
- Deleting the post, or removing its route card, clears the painting in the same update. Deleting the account cascades it.
- Only viewers who can see the post can read the painting.
- The area art code, its table and its column are gone. The journey-map paintings and posters behave as before.

## Scope

- In scope:
  - murph Web: the frame, the painting job, storage, read projection, serving route, delete lifecycle, migrations, docs and tests.
  - murph-ios: decode `painting`, show it without lines, fetch it, update fixtures.
- Out of scope:
  - Progress journey maps and their coast check. Their line moves every day, so a baked-in route doesn't fit.
  - Backfilling posts made before this change. Old route cards drop `art` at read time and show the native map.
  - A TestFlight build. That follows the normal release gate.

## Design

1. **Frame.** `routeFrame(paths)` (`engine/route-frame.ts`) returns a 3:2 Web Mercator box centered on the route's bounds, with the route filling 60% of the binding side, at least 1 km wide, east past 180 at the date line. The route card's `frame` is this box. New cards carry no `art`.
2. **Painting job.** `paintRunPost` (`health-wins/painting.ts`) runs in `after()` only when `createHealthPost` created the post (a replay starts nothing), the post has a route card and the flag is on.
   - Eligibility, `current()`: flag on, author's route capability, `findVisibleHealthPost` with the author as viewer (access and consent), author match, and the route card still on the post (cards reopened only when the version moved). Checked before the satellite request, before each image attempt and before storing.
   - Quota, once at admission: the member's recorded posts from the start of this post's UTC creation day up to and including it, deleted ones counted, at most 5.
   - Picture: Mapbox satellite of the frozen frame (1536x1024, center view, continuous across the date line), each path its own orange SVG subpath with longitudes unwrapped into the frame, then one `images.edit` (gpt-image-2.6-flare, high). Stored as a 1200x800 JPEG.
   - Allowance: `spendImageAttempt()` charges `game_place_art_budget` (150 per UTC day, shared with game art) before each attempt. Two attempts at most. A refusal or the 270 s deadline ends it quietly; no refunds and no later retries.
3. **Storage.** One nullable `health_post.painting_encrypted`: the JPEG sealed under the author's key with its own binding (`health_post`, post id, field `painting`). Publication is a conditional update on the post: author, live, the checked version, painting still empty. It does not bump the version.
4. **Read.** The page query projects `painted` (painting stored, or post under five minutes old). At the response boundary a route card drops any old `art` and gains `painting: "/api/game/v1/health/posts/{id}/painting"` when painted. Previews never carry one.
5. **Serve.** `GET /api/game/v1/health/posts/{id}/painting`: visible post, the route card still on it at that version, open the painting, recheck visibility and version, zero the buffer on failure. `withHealthRoute` sends `private, no-store`. 404 until stored.
6. **Lifecycle.** The patch that removes the route card and the soft delete both set `painting_encrypted` to null in their own update. Account deletion cascades through `health_post`. Posts stay outside the Settings export, paintings with them.
7. **Prompt.** It describes a hand-painted animated film background (gouache and watercolour, soft tree canopies, warm light, a few clouds), keeps the real streets, buildings, water and relief, and keeps every orange stroke where it is as a cream line with a thin dark outline, never joining separate strokes. It names no artist or studio.
8. **Deletions.** `area-art.ts` (`routeBounds` moved to the frame); `ensureAreaArt`, `AreaPainting` and the area branch of `makePaintedFrame`; in `place-art.ts` the member area budget, `releaseArt`, `ArtSkipped`, the `available` status and `released_claims` (claim version is `attempts`); the area branch of the art route; `routePainting` and `paintRouteAfterCommit`; `recordedPreviewDisplay`; the hide-numbers variant's `art`; the `GameAreaArtMemberBudget` model and its account-data entry.
9. **Migrations.**
   - Predeploy: add `health_post.painting_encrypted`.
   - Contract, after drain: delete `area:%` rows, drop `game_area_art_member_budget`, drop `game_place_art.released_claims`, drop `available` from the status check, and clear paintings on tombstones an older function deleted during the rollout.
10. **App.** `RouteMap` decodes `painting`; the card shows it filling the window with no line; the native snapshot and line stay the fallback; the API client accepts the path; fixtures updated.

## Privacy

- OpenAI now receives the satellite picture of the frame with the shared route drawn on it. It used to receive only the area's satellite picture. The route is the same trimmed path the member chose to share in the card; the phone's private zones and end trims apply before submission. No member, post or time goes to either provider.
- Mapbox receives the frame: a box around the route, no more than the card's own paths reveal.
- The painting shows a member's route, so it's personal. It's sealed under the author's key, served only to the post's audience, and cleared with the route card, the post or the account.

## Risks and mitigations

1. Risk: the model warps the route or joins pieces across a private gap.
   Mitigation: live proof below; the prompt forbids joining strokes; the native map stays the fallback.
2. Risk: the job dies (deploy, timeout) and the post never gets a painting.
   Mitigation: accepted. The native map shows, and there's no claim state to repair.
3. Risk: cost and abuse.
   Mitigation: only validated recorded posts from route-allowlisted members, at most 5 painted posts per member per UTC day, 2 charged attempts each, and the shared 150 per day still bounds total spend.
4. Risk: deploy skew. An old function that removes a route card or deletes a post during the rollout doesn't clear a new painting.
   Mitigation: the contract migration clears paintings on tombstones. The serving route requires the route card at the post's current version, so a painting an older writer left behind is never served (this also covers a rollback before the contract migration). Route removal can't be found in SQL (cards are sealed), so after the drain `count(*) where painting_encrypted is not null and version > 1` lists any post whose leftover bytes to inspect.
5. Risk: an in-flight composer preview made before the deploy carries the old tile frame, so its submit returns `HEALTH_ACTIVITY_CARD_CHANGED`.
   Mitigation: existing behavior; the app re-previews.

## Tasks

1. Web: frame, job, column, read projection, serving route, lifecycle, deletions, migrations, tests. Done.
2. Docs: health-wins spec, ARCHITECTURE, SECURITY, account deletion and export table, contract README. Done.
3. Live proof with real Mapbox and OpenAI. Done.
4. murph-ios: decode, render, fetch, retry a fresh painting for five minutes, fixtures, tests. Done.
5. PRs, ReviewGPT, CI, merge, deploy, the skew check above, and confirm the contract migration ran.

## Decisions

- Plan review: not required (owner 2026-12-03: plan reviews only for really big plans). A round had already started; its findings were folded in while building (`audit-packages/plan-run-paintings.md`):
  1. Accepted: one nullable column on `health_post` instead of a child table. Publication is a conditional update on the checked version, and route removal and soft delete clear it in their own updates, so a late finish can't outlive its route. The painting gets its own seal binding rather than the photo wrapper's.
  2. Accepted: eligibility is `findVisibleHealthPost` (access and consent) plus route capability plus the retained route card, checked before every external step and before storing.
  3. Partly accepted: no rollout gate. The flag is an env var (a gate means two deploys) and route recording is allowlisted, so the window is tiny. The contract migration clears tombstones, and the post-drain query in risk 4 proves no route removal slipped through.
  4. Accepted: `spendImageAttempt()` is the one atomic increment; game art calls it inside its claim transaction, run paintings before each attempt, retry included. Stories stay uncharged.
  5. Accepted: the quota is checked once at admission, anchored to the post's UTC creation day, deleted posts counted.
  6. Accepted: one subpath per path, longitudes unwrapped into the frozen frame, prompt keeps strokes apart. Unit tests cover the gap and the date line; the live proof covers a gap.
  - Extra deletions: all taken. `released_claims` was 0 on every production row (checked 2026-12-03), so `attempts` alone is the claim version.
  - Export rationale corrected: posts are outside the Settings export, so paintings are too.
- A model refusal is an outcome, not a fault: the job stops without logging.
- PR ReviewGPT round 1 (#5591): one High finding, accepted. After a supported rollback, older Web could remove a map without clearing the painting, and the URL would still serve it. Fixed in the serving route: it opens the cards at the observed version and requires the route card. A PostgreSQL case simulates an older writer's version bump (painting still served) and map removal (404 for partner and author).

## Verification

- Done:
  - `pnpm typecheck` in `apps/web`.
  - Unit suites for route cards, frame, painting picture and prompt, art route, Mapbox, place art.
  - PostgreSQL suites (`health-wins-postgres`, `health-wins-writes-postgres`, `game-progress-place-art-postgres`): eligibility before each step, removal and deletion races, five per UTC day, one retry, refusal, shared allowance at the cap, the contract migration applied twice.
  - Live proof: two synthetic walking routes in public places, each with a private stretch cut out, two paintings each with the real job functions. The true route traced over every painting sits on the painted line, corners and ends included, and the gap stays open. About 10 s and 200 to 270 KB each.
  - murph-ios: build for testing; `HealthWinCardTests`, `HealthWinsContractTests` (route card in the fixture copy updated) and `GameProgressClientTests` (painting path accepted, area art refused) pass; `GameScreensHealthRunUITests` evidence on iPhone SE and 17 Pro Max shows the painted card with no line and the native card with its line.
Completed: 2026-12-03

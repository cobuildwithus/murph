# Health card pictures

Status: completed

## Problem

murph-ios decodes a card `chart.type` it doesn't know as `.unknown` and draws
the card's words plus "Update Murph to see this card". Every new card type
therefore needs a TestFlight build before friends can see it.

## Design

A card can carry a server-rendered picture of itself. Bridge builds (the next
murph-ios build and later) draw the picture whenever the chart is `.unknown`.
After the bridge, a new card type ships with the server alone.

- `apps/web/src/lib/health-wins/pictures/` owns the registry. `NATIVE_CHART_TYPES`
  lists the chart types the bridge build draws natively. The registry's type is
  `{ [T in Exclude<ChartType, NativeChartType>]: Renderer<T> }`, so a new chart
  type fails typecheck until it has a picture.
- Pictures are rendered on request with `next/og` from the frozen card spec. No
  new storage, backfill or deletion bookkeeping. Responses are private, no-store.
- Routes:
  - `GET /api/game/v1/health/posts/:id/cards/:cardId/picture` for a post's card.
    Uses `readVisibleFrozenCard` before rendering and
    `assertVisibleFrozenCardCurrent` after, like See yours.
  - `GET /api/game/v1/health/wins/:id/picture` for the member's own candidate
    (the composer and the share preview).
- Read-time only: each card JSON that has a picture gains `picture`, the route
  path. The frozen bytes and `specRevision` never change. This covers the feed,
  profile, opened post, notification thumbs and candidate lists.
- iOS accepts only paths under `/api/game/v1/health/` that end in `/picture`, on
  the API host, with no query or fragment. Future picture routes then work on
  bridge builds.

## Bridge build (murph-ios)

- `HealthWinCard.picture` is decoded. The card view draws it when the chart is
  `.unknown`, or keeps the update line when there is no picture.
- The store loads pictures the way it loads arts, using the existing authed image
  fetch with the new path rule.
- Notification rows of an unknown kind draw from the server's words, faces,
  thumb and open, instead of being dropped.

## Combine share post (after the bridge)

The Combine cards are picture cards: their chart types are never drawn
natively, so their look can change with a server deploy. They ship in a
follow-up with its own plan: the `combine:<sessionId>:<part>` candidate, its
renderers, Share on Murph and the share sheet.

## Deploy order

1. Web: routes and the `picture` field. Today's builds ignore the new field.
2. murph-ios bridge build on TestFlight.
3. New card types: server only.

## Verification

- Web: route tests cover a native chart (404), a hidden post (404), a picture
  type (200 PNG, private headers) and a stale version (404). Also unit tests for
  injection, typecheck, and the OG asset trace check.
- iOS: decoder tests for `picture`, an unknown notification kind and the path
  rule; gallery screenshots of an unknown chart with and without a picture.

ReviewGPT waived by the owner (2026-11-29). The planned Codex bug hunt could
not run: the Codex account hit its usage limit (resets 2026-12-05) during
implementation. The parent reviewed the full diff instead.

## Outcome

- Web: `pictures/` registry (`NATIVE_CHART_TYPES` plus a mapped registry type
  that is empty today), both picture routes, read-time `picture` on post cards
  and candidate previews (current set, payoffs, See yours, recordings once
  published). No chart type has a renderer yet, so production output is
  unchanged until the Combine follow-up.
- Verified: focused vitest (pictures, see-yours, card-options), web
  typecheck, oxlint, production `next build` and `og-assets:trace-check`
  (20 traces, both new routes carry the fonts and logo).
- Native list check: every chart type murph-ios decodes on origin/main
  (`HealthWinCard.Chart`) is in `NATIVE_CHART_TYPES`, and no other.
Updated: 2026-12-01
Completed: 2026-12-01

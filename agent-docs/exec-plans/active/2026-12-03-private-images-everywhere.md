# Feed images in private Cloudflare Images

Status: active
Created: 2026-12-03
Updated: 2026-12-03

## Decision

On 2026-12-03 the owner chose to store and deliver these images through the private Cloudflare Images path that weekly game images already use:
- health post photos;
- run paintings;
- the medal reference photo;
- generated medal shares;
- shared place art (town posters and journey base maps).

Run paintings currently live inline in Postgres (`health_post.painting_encrypted`). Place art lives unsealed in `game_place_art.bytes`. Photos, the medal photo and shares are Murph-sealed envelopes in Progress R2.

What the owner accepted in exchange for CDN delivery and resizing:
- Cloudflare can read these bytes;
- one leaked Images credential exposes them;
- a signed URL works for up to five minutes after access is revoked.

Images stay private:
- `requireSignedURLs: true`, with no public-bypass variant;
- Web authorizes every viewer before the Worker signs a five-minute URL;
- no Murph bearer token reaches the CDN.

Stays as is:
- **Progress pictures** stay Murph-sealed in R2 (owner's choice: private, owner-only, the most sensitive images, rarely loaded).
- **Game images** are already on this path.
- **Out of scope:** meals, vault/runtime media, recaps, clinical records, print and chat sends, on-demand renderings, and Open Graph or message cards.

## Production data (read-only, 2026-12-03)

| Kind | Rows |
| --- | --- |
| Health photos | 2 published |
| Paintings | 2 |
| Medal photo | 1 current |
| Medal shares | 8 ready, 1 retired |
| Place art | 15 posters ready, 4 maps ready, 1 map failed (4.1 MB in Postgres) |

Every member image belongs to one member (the owner), who asked that their images be kept.

## One primitive: the existing game image store, plus exclusive keys and purge

`apps/cloudflare/src/game-image-store.ts` already provides:
- receipt-before-fence uploads, private-flag confirmation and conditional pointer election;
- five-minute signed delivery and the `imagedelivery.net` origin check;
- the account-deletion sweep by creator.

`apps/cloudflare/scripts/deploy-game-images.ts` already refuses a deploy when any account variant bypasses signed URLs, and checks the four renditions.

Today's keys are content addressed (`{sha256}.{jpg|heic}` under the member). That fits game photos, which are kept until account deletion. It does not fit images that must be deleted on their own: a health photo with the same bytes as a game photo must not share its provider object. Two changes:

1. **Exclusive key.** A second, strict id grammar `x/{uuid}`.
   - Its pointer lives under a separate subprefix, so it never collides with or is readable as a game hash key.
   - The caller passes the expected SHA-256. The Worker recomputes it and rejects a mismatch. The same digest on an existing pointer is an idempotent success; a different digest is a conflict.
   - Game media routes and `authorizeReads` never accept an `x/` key.
2. **Purge.** Owner-bound `purge(key)`:
   - replaces the pointer with a content-free tombstone (conditional on the pointer's ETag), then deletes the provider image;
   - `stat` and `delivery` treat a tombstone as missing, and an upload onto a tombstone fails;
   - deleting an already-missing image is a success.

Control client (`packages/cloudflare-hosted-control`): add `putPrivateImage`, `privateImageDelivery`, `statPrivateImage` and `purgePrivateImage` on the same `game-images` routes (`stage`, `delivery`, `stat`, and a new `purge`). Same OIDC and owner binding. The binding name stays `GAME_IMAGES`.

Web helpers, in one module (`apps/web/src/lib/private-images.ts`):
- `stagePrivateImage(owner, key, bytes)`;
- `signedPrivateImage(owner, key, variant)`, which returns `{url, expiresAt}`;
- `purgePrivateImage(owner, key)`;
- `readPrivateImage(owner, key)`: Web signs the `photo` rendition and fetches it, with a time and byte bound, for server-side reads (export, the medal photo as model input, and the map compositor's art). The `photo` rendition fits 1600 px. Health photos can be up to 2048 px, so a large one is downscaled when shown or exported, which is acceptable for phones. There is no new original-read operation.

No new variants: feeds use `photo` (1600 scale-down) or `avatar` (600 scale-down). Both keep the whole image, including the 3:2 painting and the 2:3 share.

## Per kind

- **Health post photos.** `health_post_attachment` gains a nullable `image_key`. Upload keeps today's decode, rotate, strip and 2 MiB checks, then stages `x/{uuid}` under the author.
  - The row is reserved as pending before the stage, and ready/published work as today.
  - Retire runs in the same transaction as before. Purge goes through `purgeRetiredHealthAttachments` and discard, as before, with `purgePrivateImage` in place of `purgeProgressMedia`.
  - A row with `storage_key_encrypted` and no `image_key` is a legacy row: read by the old sealed path until migrated.
- **Run paintings.** `health_post_attachment` gains `kind` (`photo` | `painting`), with one live row per `(post_id, kind)`; retired rows don't hold the slot. A post can hold one photo and one painting through a single parent relationship.
  - The photo draft quota and discard filter on `kind = 'photo'`.
  - Post deletion retires every attachment of the post. Removing the map retires only the painting. Purge handles every retired attachment of the post, not just one.
  - `paintRunPost` reserves the painting row after generation succeeds, just before the stage, so a refusal creates no reservation.
  - It publishes in one transaction that conditionally updates the parent post at the observed version, keeping today's serialization against edits and deletion, and requires its own reservation to still be pending.
  - A known stage or publish failure retires the reservation and purges it. An interrupted reservation is replayed by the next paint attempt for that post and by post cleanup. There is no automatic stale sweeper, and none is claimed.
  - `painted`, the readiness SQL and `unpaintedRunPosts` read the slot.
  - `readVisiblePostPainting` keeps every check: audience, route card at the observed version, and the final recheck.
- **Medal reference photo** (`game_progress_share_photo`) and **medal shares** (`game_progress_share`). Each gains a nullable `image_key`. Writers stage instead of `putProgressPic`; the existing retire and purge paths call `purgePrivateImage`. Share generation reads the reference with `readPrivateImage`. Export uses `readPrivateImage`.
- **Place art** (`game_place_art`). This is shared art, not member data.
  - It is staged under one reserved storage owner on the existing owner-bound routes. The constant is outside the member id namespace and is chosen only by the place-art storage module. There is no member row and no new route group; public inputs never select the owner.
  - Each generation attempt uses a fresh exclusive key and publishes only while it still owns the claim. A known loser purges its key. Member deletion never sweeps the reserved owner, so a remaining ambiguous upload follows the existing operator reconciliation.
  - `readArtBytes(key)` stays the domain reader. During migration it resolves legacy bytes or the image key; afterwards it reads through `readPrivateImage`. The Progress map compositor keeps using it, so maps stay painted.
  - `image_key` replaces `bytes`.
  - Story rows keep JSON in `bytes` today, so add `story_json` and move them first.
  - This kind ships last.

## Delivery to the app

Each converted GET (`health/photos/{id}`, `health/posts/{id}/painting`, `progress/share-photo`, `progress/shares/{awardId}/image`, `progress/art/{key}`) accepts `?delivery=signed&variant=photo|avatar`.
- For a moved image, after today's authorization it always returns `{url, expiresAt}`, private and no-store, and repeats any existing final recheck before answering.
- There is no byte proxy for old builds (owner rule: everyone updates). The iOS change ships first.
- A row not yet migrated keeps its current byte response until the migration runs. The contract PR deletes that path.
- Signed URLs never reach logs or stored responses.

iOS: the existing two-hop loader in `GameAPIClient` (`media(at:)`) becomes one private `authorizedImage` helper. `healthPhoto` and the stored-image paths of `progressImage(at:)` (painting, share image, medal photo, art) use it with `variant=photo`. It keeps the bytes fallback, so it ships before Web. Pics, maps and card pictures are unchanged.

## Moving existing data

One Ops action, `POST /api/ops/image-migration {memberId}`, the same shape as `ops/run-paintings`. The existing rows and their legacy keys are the work list. During the expand phase Web reads and purges both stores.

For each live sealed health photo, current medal photo and ready share:
1. open the existing copy with today's reader;
2. stage it under a fresh exclusive key;
3. verify a signed `photo` delivery returns the image;
4. set `image_key` with a compare-and-set on the row still being live, purging the new key if that compare-and-set loses;
5. purge the old R2 object, and clear the legacy locator only after the purge is confirmed.

Other rules:
- A row with both an `image_key` and a legacy locator is revisited until its old object is gone.
- Retired and failed legacy rows are purged through their existing cleanup paths, keeping attempt metadata and quota counts.
- The medal tables use `storage_key` as their primary key, so it stays the attempt identity. The old-key purge is replayed idempotently and the key is not cleared.
- Each inline painting becomes a painting attachment, and `painting_encrypted` is cleared in the same transaction.

The action is idempotent and answers counts. The contract PR waits until live conversion and legacy cleanup are both complete. Place art moves with its own PR (copy the 19 rows, the same shape). The Ops routes are deleted in the cleanup PR.

## Disclosure

Before the first new write, the privacy policy, consumer health data notice and privacy policy, security page, SECURITY.md exception, ARCHITECTURE and the health-wins spec say that Cloudflare stores and resizes these images and can read them, and that Murph checks each viewer before issuing a link that works for up to five minutes. Match the strength of the existing "encrypted at rest" claims; never overclaim. The full list of places to edit is in the earlier inventory draft, kept in the review package.

## PR series

The release order puts the updated app before any converted Web response; PRs can be written in parallel. The first new Images write is the Web rollback boundary.

1. **Worker and control:** exclusive keys, purge, control methods, tests. Deploy the Worker, then publish the client. Old Web is unaffected.
2. **iOS:** the signed loader with its bytes fallback (parent, Opus). It ships to TestFlight before PR 3 is deployed.
3. **Web health:**
   - schema: `image_key` and `painting_post_id` (predeploy);
   - photo and painting writers, readers and signed delivery;
   - the migration Ops route;
   - disclosure copy.
   - After deploy, run the migration for the owner and verify.
4. **Web medal photo and shares:** the same pattern, plus migration in the same Ops route.
5. **Place art:** stage each poster and base map under `shared:place-art` and publish its fresh key against the making attempt. Hosted member IDs start with `hbm_`, and the member migration path rejects this owner, so no member can hold it. Stories finish into `story_json`.
   - Deploy the additive columns and widened ready-payload check before Web. Once a write or copy publishes an image key or story JSON, a rollback must retain the dual reader.
   - Run `POST /api/ops/image-migration` with `{"placeArt":true}`. It copies ready stories first, then verifies up to 32 ready JPEGs per call, one at a time, before swapping each row’s bytes for the elected key. Repeat until the action reports zero conversions. Failed rows retain their claim history.
   - Check a signed poster in the app and a painted map with its route line before the contract step. Known losers purge best effort. An interrupted upload or an unacknowledged publish can leave an object for shared-owner reconciliation.
6. **Contract:** drop `painting_encrypted`, `storage_key_encrypted`, the medal and share sealed paths, `game_place_art.bytes` and the migration route; enforce `image_key` NOT NULL where live.

## Verification

- Worker tests:
  - exclusive key grammar and isolation from hash keys;
  - digest mismatch and idempotent retry;
  - purge over live, missing and tombstoned keys;
  - an upload racing a purge;
  - signed delivery after purge returns missing.
- Web PostgreSQL tests per kind:
  - lifecycle and races, audience denial, painting route-card checks;
  - migration idempotence;
  - account deletion purge (existing sweep).
- Production smoke after each deploy: a signed URL returns 200; an unsigned URL is rejected for each variant; the owner's migrated images render in the app.

## Risks

- **Orphaned provider image:** an ambiguous upload leaves a receipt and the creator sweep finds it at account deletion. A lost publish race leaves a pending or retired row that cleanup purges.
- **Served after removal:** a URL already issued lives up to five minutes. New signatures need a live row.
- **Cost:** $5 per 100k stored images per month and $1 per 100k deliveries. The current volume is negligible.

## Plan review

ReviewGPT, 2026-12-03, mountain lane (`audit-packages/plan-private-images-everywhere.md`). All findings accepted:
1. **Migration recovery** (keep legacy locators until purge is confirmed, verify signed delivery first, retired/failed legacy rows, medal primary keys, painting in one transaction): accepted, see "Moving existing data".
2. **iOS before converted Web responses:** accepted, see "PR series".
3. **One `post_id` with `kind`** instead of `painting_post_id`, with lifecycle predicates by kind, reservation after generation, and the parent compare-and-set kept: accepted.
4. **Delete PR 1's discard-receipt replay:** a confirmed-private loser is deleted best effort and the creator sweep removes any orphan; privacy-unconfirmed and ambiguous uploads keep today's handling. Accepted.
5. **Reserved owner on the existing routes** for place art, with no shared route group: accepted.
6. **`readArtBytes` stays the reader** for delivery and the map compositor: accepted.
- Correction: health photos can be 2048 px, and the `photo` rendition downsamples them: recorded.

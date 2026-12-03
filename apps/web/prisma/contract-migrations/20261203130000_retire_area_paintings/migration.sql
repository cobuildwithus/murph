-- Run paintings are per post now (health_post.painting_encrypted). Apply only after the Web deployment that
-- no longer claims, refunds or serves shared area paintings is serving and old functions have drained.
DELETE FROM "game_place_art" WHERE "key" LIKE 'area:%';
DROP TABLE IF EXISTS "game_area_art_member_budget";
ALTER TABLE "game_place_art" DROP COLUMN IF EXISTS "released_claims";
-- Only a refunded area claim was ever 'available'.
ALTER TABLE "game_place_art" DROP CONSTRAINT IF EXISTS "game_place_art_status_check";
ALTER TABLE "game_place_art" ADD CONSTRAINT "game_place_art_status_check" CHECK ("status" IN ('making', 'ready', 'failed'));
-- Older Web deleting a post during the rollout did not clear its painting.
UPDATE "health_post" SET "painting_encrypted" = NULL WHERE "deleted_at" IS NOT NULL AND "painting_encrypted" IS NOT NULL;

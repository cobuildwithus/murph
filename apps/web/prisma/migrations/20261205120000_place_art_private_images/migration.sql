BEGIN;

ALTER TABLE "game_place_art"
  ADD COLUMN "image_key" TEXT,
  ADD COLUMN "story_json" TEXT,
  DROP CONSTRAINT "game_place_art_ready_bytes_check",
  ADD CONSTRAINT "game_place_art_payload_check" CHECK (
    num_nonnulls(bytes, image_key, story_json) = CASE WHEN status = 'ready' THEN 1 ELSE 0 END
    AND (image_key IS NULL OR kind IN ('poster', 'map'))
    AND (story_json IS NULL OR kind = 'story')
  ) NOT VALID;

CREATE UNIQUE INDEX "game_place_art_image_key_key" ON "game_place_art" ("image_key");

COMMIT;

ALTER TABLE "game_place_art" VALIDATE CONSTRAINT "game_place_art_payload_check";

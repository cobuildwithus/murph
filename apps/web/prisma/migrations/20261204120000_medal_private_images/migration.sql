BEGIN;

ALTER TABLE "game_progress_share_photo" ADD COLUMN "image_key" TEXT;
CREATE UNIQUE INDEX "game_progress_share_photo_image_key_key" ON "game_progress_share_photo" ("image_key");
ALTER TABLE "game_progress_share" ADD COLUMN "image_key" TEXT;
CREATE UNIQUE INDEX "game_progress_share_image_key_key" ON "game_progress_share" ("image_key");

COMMIT;

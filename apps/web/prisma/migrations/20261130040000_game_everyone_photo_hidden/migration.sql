-- Name only on Everyone. Existing members keep showing their photo.
ALTER TABLE "game_profile" ADD COLUMN "everyone_photo_hidden" BOOLEAN NOT NULL DEFAULT false;

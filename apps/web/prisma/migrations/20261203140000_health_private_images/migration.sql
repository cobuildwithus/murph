BEGIN;

ALTER TABLE "health_post_attachment"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'photo' CHECK ("kind" IN ('photo', 'painting')),
  ADD COLUMN "image_key" TEXT,
  ADD COLUMN "migration_image_key" TEXT,
  ALTER COLUMN "storage_key_encrypted" DROP NOT NULL;

CREATE UNIQUE INDEX "health_post_attachment_image_key_key" ON "health_post_attachment" ("image_key");
CREATE UNIQUE INDEX "health_post_attachment_live_slot" ON "health_post_attachment" ("post_id", "kind")
  WHERE "post_id" IS NOT NULL AND "status" <> 'retired';
DROP INDEX "health_post_attachment_post_id_key";

COMMIT;

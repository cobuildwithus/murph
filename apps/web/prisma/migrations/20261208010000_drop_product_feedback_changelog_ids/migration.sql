-- The changelog was removed in #5733, and nothing has read or written these
-- ids since.
ALTER TABLE "hosted_product_feedback" DROP COLUMN "related_changelog_item_ids_json";

-- Run after the Web deployment removing the changelog ids field is live and drained.
ALTER TABLE "hosted_product_feedback" DROP COLUMN IF EXISTS "related_changelog_item_ids_json";

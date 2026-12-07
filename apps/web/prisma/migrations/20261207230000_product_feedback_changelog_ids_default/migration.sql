-- The changelog is gone, so Web stops writing changelog ids. A default lets the
-- new code insert without the column while the old code still writes it; a
-- later migration drops the column.
ALTER TABLE "hosted_product_feedback" ALTER COLUMN "related_changelog_item_ids_json" SET DEFAULT '[]'::jsonb;

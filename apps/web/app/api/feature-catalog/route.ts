import {
  FEATURE_CATALOG_FEED_SCHEMA,
  FEATURE_CATALOG_ITEMS,
} from "@/src/lib/feature-catalog";

const CACHE_CONTROL = "public, s-maxage=300, stale-while-revalidate=3600";

export function GET(): Response {
  return Response.json(
    {
      schema: FEATURE_CATALOG_FEED_SCHEMA,
      items: FEATURE_CATALOG_ITEMS,
    },
    {
      headers: {
        "Cache-Control": CACHE_CONTROL,
      },
    },
  );
}

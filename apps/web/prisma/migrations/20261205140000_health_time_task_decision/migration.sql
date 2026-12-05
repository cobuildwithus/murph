CREATE TABLE "health_time_task_decision" (
    "catalog_version" TEXT NOT NULL,
    "lookup" TEXT NOT NULL,
    "class" TEXT NOT NULL,
    "dose" DOUBLE PRECISION CHECK ("dose" > 0 AND "dose" < 'Infinity'::float8),
    "unit" TEXT NOT NULL,
    PRIMARY KEY ("catalog_version", "lookup")
);

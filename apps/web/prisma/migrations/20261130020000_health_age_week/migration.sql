CREATE TABLE "health_age_week" (
  "member_id" TEXT NOT NULL REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "week_start" VARCHAR(10) NOT NULL,
  "model_version" TEXT NOT NULL,
  "point_encrypted" TEXT NOT NULL,
  CONSTRAINT "health_age_week_pkey" PRIMARY KEY ("member_id", "week_start")
);

CREATE TABLE "health_age_notice" (
  "member_id" TEXT PRIMARY KEY REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "next_check_at" TIMESTAMPTZ(3),
  "enrolled_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "health_age_notice_next_check_at_member_id_idx" ON "health_age_notice" ("next_check_at", "member_id");

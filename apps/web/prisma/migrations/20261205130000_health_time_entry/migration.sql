CREATE TABLE "health_time_entry" (
    "member_id" TEXT NOT NULL REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "lookup" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receipt_encrypted" TEXT NOT NULL,
    CONSTRAINT "health_time_entry_pkey" PRIMARY KEY ("member_id", "lookup")
);
CREATE INDEX "health_time_entry_member_id_day_idx" ON "health_time_entry"("member_id", "day");

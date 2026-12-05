CREATE TYPE "HealthTimeKind" AS ENUM ('occurrence', 'week_pin', 'week_seal');

CREATE TABLE "health_time_entry" (
    "member_id" TEXT NOT NULL REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "lookup" TEXT NOT NULL,
    "kind" "HealthTimeKind" NOT NULL,
    "sequence" INTEGER NOT NULL CHECK ("sequence" > 0),
    "day" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receipt_encrypted" TEXT NOT NULL,
    CONSTRAINT "health_time_entry_pkey" PRIMARY KEY ("member_id", "lookup")
);
CREATE INDEX "health_time_entry_member_id_day_idx" ON "health_time_entry"("member_id", "day");
CREATE UNIQUE INDEX "health_time_entry_member_id_sequence_key" ON "health_time_entry"("member_id", "sequence");

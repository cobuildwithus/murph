-- New tables only: old Web writers never touch them during promotion.
CREATE TABLE "health_commitment" (
    "id" TEXT NOT NULL,
    "member_id" TEXT NOT NULL,
    "idea_key" TEXT NOT NULL,
    "spec_encrypted" TEXT NOT NULL,
    "started_on" DATE NOT NULL,
    "paused_until" DATE,
    "stopped_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "health_commitment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "health_commitment_member_id_stopped_at_idx" ON "health_commitment"("member_id", "stopped_at");
-- One active commitment per idea.
CREATE UNIQUE INDEX "health_commitment_active_idea_key" ON "health_commitment"("member_id", "idea_key") WHERE "stopped_at" IS NULL;
ALTER TABLE "health_commitment" ADD CONSTRAINT "health_commitment_member_id_fkey"
    FOREIGN KEY ("member_id") REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "health_commitment_day" (
    "commitment_id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    CONSTRAINT "health_commitment_day_pkey" PRIMARY KEY ("commitment_id", "date")
);
ALTER TABLE "health_commitment_day" ADD CONSTRAINT "health_commitment_day_commitment_id_fkey"
    FOREIGN KEY ("commitment_id") REFERENCES "health_commitment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "health_idea_snooze" (
    "member_id" TEXT NOT NULL,
    "idea_key" TEXT NOT NULL,
    "until" DATE NOT NULL,
    CONSTRAINT "health_idea_snooze_pkey" PRIMARY KEY ("member_id", "idea_key")
);
ALTER TABLE "health_idea_snooze" ADD CONSTRAINT "health_idea_snooze_member_id_fkey"
    FOREIGN KEY ("member_id") REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "health_commitment_reminder" (
    "member_id" TEXT NOT NULL,
    "next_at" TIMESTAMPTZ(3),
    "asked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "health_commitment_reminder_pkey" PRIMARY KEY ("member_id")
);
CREATE INDEX "health_commitment_reminder_next_at_member_id_idx" ON "health_commitment_reminder"("next_at", "member_id");
ALTER TABLE "health_commitment_reminder" ADD CONSTRAINT "health_commitment_reminder_member_id_fkey"
    FOREIGN KEY ("member_id") REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

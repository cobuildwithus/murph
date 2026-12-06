ALTER TABLE "health_commitment" ADD COLUMN "ends_on" DATE;

-- Starts are serialized on the member row. Keep uniqueness for open-ended goals
-- while allowing another term after a dated goal finishes.
DROP INDEX "health_commitment_active_idea_key";
CREATE UNIQUE INDEX "health_commitment_open_idea_key" ON "health_commitment" ("member_id", "idea_key")
  WHERE "stopped_at" IS NULL AND "ends_on" IS NULL;

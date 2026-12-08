-- Ride and hike record routes too. Only widens the kind set; old rows and old writers stay valid.
-- Replace atomically with NOT VALID, then validate without the metadata lock.
ALTER TABLE "health_activity_kind_decision"
  DROP CONSTRAINT "health_activity_kind_decision_kind_check",
  ADD CONSTRAINT "health_activity_kind_decision_kind_check"
    CHECK ("kind" IN ('run', 'walk', 'ride', 'hike', 'sauna', 'cold_plunge', 'lift', 'other')) NOT VALID;
ALTER TABLE "health_activity_kind_decision"
  VALIDATE CONSTRAINT "health_activity_kind_decision_kind_check";

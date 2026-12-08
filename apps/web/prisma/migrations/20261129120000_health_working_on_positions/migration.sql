ALTER TABLE health_working_on
  DROP CONSTRAINT health_working_on_position_check,
  ADD CONSTRAINT health_working_on_position_check CHECK (position >= 0) NOT VALID;

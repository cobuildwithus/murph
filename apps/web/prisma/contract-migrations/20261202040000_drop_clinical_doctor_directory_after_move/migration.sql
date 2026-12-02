-- The CMS doctor directory now lives in its own database (MURPH_DOCTOR_DIRECTORY_DB_URL).
-- Apply only after the Web deployment that reads it there is serving and old functions have drained.
DROP TABLE IF EXISTS "clinical_doctor_directory";

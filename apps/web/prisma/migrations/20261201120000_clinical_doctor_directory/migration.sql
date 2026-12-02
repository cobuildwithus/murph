CREATE TABLE "clinical_doctor_directory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "npi" TEXT NOT NULL,
    "normalized_name" TEXT NOT NULL,
    "normalized_last_name" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "credentials" TEXT,
    "primary_specialty" TEXT,
    "practice_name" TEXT,
    "street" TEXT[] NOT NULL,
    "city" TEXT,
    "normalized_city" TEXT NOT NULL,
    "state" TEXT,
    "postal_code" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "portal_candidates" JSONB NOT NULL,
    "source_version" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "clinical_doctor_candidates_bound" CHECK (
        jsonb_typeof("portal_candidates") = 'array' AND jsonb_array_length("portal_candidates") <= 8
        AND octet_length("portal_candidates"::text) <= 8192
    )
);
CREATE INDEX "clinical_doctor_directory_npi_idx" ON "clinical_doctor_directory" ("npi");
CREATE INDEX "clinical_doctor_directory_normalized_name_idx" ON "clinical_doctor_directory" ("normalized_name");
CREATE INDEX "clinical_doctor_name_state_city_idx"
    ON "clinical_doctor_directory" ("normalized_last_name", "state", "normalized_city");
CREATE INDEX "clinical_doctor_name_zip_idx"
    ON "clinical_doctor_directory" ("normalized_last_name", "postal_code");
CREATE INDEX "clinical_doctor_directory_source_version_idx" ON "clinical_doctor_directory" ("source_version");
-- PostgreSQL's pattern operator class keeps prefix searches indexed under non-C locales.
CREATE INDEX "clinical_doctor_name_prefix_idx" ON "clinical_doctor_directory" ("normalized_name" text_pattern_ops);
CREATE INDEX "clinical_doctor_last_name_prefix_idx" ON "clinical_doctor_directory" ("normalized_last_name" text_pattern_ops);

CREATE TABLE "clinical_doctor_lookup_cache" (
    "query_hash" TEXT NOT NULL PRIMARY KEY,
    "status" TEXT NOT NULL CHECK ("status" IN ('matched', 'unsupported_office', 'not_found')),
    "result" JSONB NOT NULL CHECK (octet_length("result"::text) <= 32768),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "clinical_doctor_lookup_cache_expires_at_idx" ON "clinical_doctor_lookup_cache" ("expires_at");

CREATE TABLE "clinical_doctor_office_request" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "member_id" TEXT NOT NULL,
    "office_key" TEXT NOT NULL,
    "doctor_display_name" TEXT NOT NULL,
    "npi" TEXT,
    "practice_name" TEXT,
    "city" TEXT,
    "state" TEXT,
    "postal_code" TEXT,
    "website_url" TEXT,
    "match_source" TEXT NOT NULL CHECK ("match_source" IN ('cms', 'web_lookup', 'manual')),
    "alert_sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "clinical_doctor_office_request_member_id_fkey"
        FOREIGN KEY ("member_id") REFERENCES "hosted_member"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "clinical_doctor_office_request_member_id_office_key_key"
    ON "clinical_doctor_office_request" ("member_id", "office_key");
CREATE INDEX "clinical_doctor_office_request_created_at_idx" ON "clinical_doctor_office_request" ("created_at");
CREATE INDEX "clinical_doctor_office_request_member_id_created_at_idx"
    ON "clinical_doctor_office_request" ("member_id", "created_at");

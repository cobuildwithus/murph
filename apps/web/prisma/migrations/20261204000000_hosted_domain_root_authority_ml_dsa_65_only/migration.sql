-- Release the metadata lock before scanning retained rows. The existing
-- signature shape constraint continues to cover retired audit records.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE hosted_user_crypto_envelope
  DROP CONSTRAINT IF EXISTS hosted_user_crypto_envelope_readable_authority_alg,
  ADD CONSTRAINT hosted_user_crypto_envelope_readable_authority_alg CHECK (
    status NOT IN ('active', 'decrypt_only')
    OR (signed_envelope_json #>> '{authoritySignature,alg}') IS NOT DISTINCT FROM 'GCP-KMS-ML-DSA-65'
  ) NOT VALID;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE hosted_user_crypto_envelope VALIDATE CONSTRAINT hosted_user_crypto_envelope_readable_authority_alg;
COMMIT;

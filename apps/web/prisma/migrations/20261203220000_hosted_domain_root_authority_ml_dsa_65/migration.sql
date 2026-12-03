-- Release the metadata lock before validating retained envelopes.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE hosted_user_crypto_envelope
  DROP CONSTRAINT hosted_user_crypto_envelope_authority_signature_shape,
  ADD CONSTRAINT hosted_user_crypto_envelope_authority_signature_shape CHECK (
    jsonb_typeof(signed_envelope_json->'authoritySignature') = 'object'
    AND coalesce(signed_envelope_json #>> '{authoritySignature,alg}', '') IN ('GCP-KMS-EC-P256-SHA256', 'GCP-KMS-ML-DSA-65')
    AND length(coalesce(signed_envelope_json #>> '{authoritySignature,keyVersionName}', '')) > 0
    AND length(coalesce(signed_envelope_json #>> '{authoritySignature,signature}', '')) > 0
    AND length(coalesce(signed_envelope_json #>> '{authoritySignature,signedAt}', '')) > 0
  ) NOT VALID;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE hosted_user_crypto_envelope
  VALIDATE CONSTRAINT hosted_user_crypto_envelope_authority_signature_shape;
COMMIT;

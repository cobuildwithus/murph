import { generateKeyPairSync } from "node:crypto";
import {
  TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK,
  TEST_HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID,
} from "../hosted-execution-fixtures.ts";

export const recoveryRecipients = ["ML-KEM-768", "ML-KEM-768 with a previous root"] as const;
export type RecoveryRecipient = typeof recoveryRecipients[number];

export function recoveryRecipientFixture(mode: RecoveryRecipient) {
  const previousId = TEST_HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID;
  const kem = generateKeyPairSync("ml-kem-768");
  const publicJwk = kem.publicKey.export({ format: "jwk" });
  const privateJwk = kem.privateKey.export({ format: "jwk" });
  const activeId = "automation-kem";
  const historical = mode === "ML-KEM-768 with a previous root";
  return {
    publicJwk,
    rootRecipient: historical ? undefined : { recipientPublicJwk: publicJwk, recipientKeyId: activeId },
    env: {
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID: activeId,
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK: JSON.stringify(privateJwk),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON: historical ? JSON.stringify({
        [previousId]: { recipient: "cloudflare-automation-secret", privateJwk: TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK, status: "decrypt_only" },
      }) : undefined,
    },
  };
}

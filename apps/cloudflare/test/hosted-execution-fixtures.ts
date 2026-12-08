import { generateKeyPairSync } from "node:crypto";

export const TEST_AUTOMATION_RECIPIENT_KEY_ID = "automation:v1";
export const TEST_RECOVERY_RECIPIENT_KEY_ID = "recovery:v1";
export const TEST_TEE_AUTOMATION_RECIPIENT_KEY_ID = "tee-automation:v1";
const automation = generateKeyPairSync("ml-kem-768");
const authority = generateKeyPairSync("ml-dsa-65");
const callback = generateKeyPairSync("ml-dsa-65");
export const TEST_AUTHORITY_PRIVATE_JWK = authority.privateKey.export({ format: "jwk" });
export const TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK = automation.privateKey.export({ format: "jwk" });
export const TEST_AUTOMATION_RECIPIENT_PUBLIC_JWK = automation.publicKey.export({ format: "jwk" });
export const TEST_TEE_AUTOMATION_RECIPIENT_PUBLIC_JWK = TEST_AUTOMATION_RECIPIENT_PUBLIC_JWK;

export const TEST_AUTOMATION_RECIPIENT_PUBLIC_JWK_JSON = JSON.stringify(
  TEST_AUTOMATION_RECIPIENT_PUBLIC_JWK,
);
export const TEST_RECOVERY_RECIPIENT_PUBLIC_JWK_JSON = JSON.stringify(
  TEST_AUTOMATION_RECIPIENT_PUBLIC_JWK,
);
export const TEST_TEE_AUTOMATION_RECIPIENT_PUBLIC_JWK_JSON = JSON.stringify(
  TEST_TEE_AUTOMATION_RECIPIENT_PUBLIC_JWK,
);

export const TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK_JSON = JSON.stringify(
  TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK,
);
export const TEST_HOSTED_WEB_CALLBACK_PRIVATE_JWK_JSON = JSON.stringify(
  callback.privateKey.export({ format: "jwk" }),
);
export const TEST_HOSTED_WEB_CALLBACK_PUBLIC_JWK_JSON = JSON.stringify(
  callback.publicKey.export({ format: "jwk" }),
);
export const TEST_HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION =
  "projects/murph-test/locations/global/keyRings/ring/cryptoKeys/sign/cryptoKeyVersions/1";
export const TEST_HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM = authority.publicKey.export({ format: "pem", type: "spki" }).toString();
export const TEST_HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID =
  "cloudflare-automation:v1";

export function createHostedExecutionTestEnv(
  overrides: Partial<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  return {
    HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION:
      TEST_HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION,
    HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM:
      TEST_HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM,
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID:
      TEST_HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID,
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK:
      TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK_JSON,
    HOSTED_CRYPTO_ENV: "test",
    HOSTED_EXECUTION_VERCEL_OIDC_PROJECT_NAME: "murph-web",
    HOSTED_EXECUTION_VERCEL_OIDC_TEAM_SLUG: "murph-team",
    HOSTED_WEB_BASE_URL: "https://web.example.test",
    HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK: TEST_HOSTED_WEB_CALLBACK_PRIVATE_JWK_JSON,
    ...overrides,
  };
}

import { generateKeyPairSync } from "node:crypto";
import { recoveryPublicKey } from "../../scripts/checkpoint-recovery-envelope.ts";

export const recoveryPrivateKeyPem = generateKeyPairSync("ml-kem-768").privateKey.export({ type: "pkcs8", format: "pem" });
export const recoveryKeyEnv = { HOSTED_CRYPTO_CHECKPOINT_RECOVERY_PRIVATE_KEY: recoveryPrivateKeyPem };
export const recoveryRecipient = recoveryPublicKey(recoveryPrivateKeyPem);

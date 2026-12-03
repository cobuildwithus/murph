import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { COSEALG, isoCBOR } from "@simplewebauthn/server/helpers";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { approvalWebAuthnChallenge, type ApprovalPasskey } from "@/src/lib/sensitive-actions/webauthn";

type TestAlgorithm = COSEALG.ES256 | COSEALG.EdDSA | COSEALG.RS256 | COSEALG.ML_DSA_44 | COSEALG.ML_DSA_65 | COSEALG.ML_DSA_87;

function coseKey(alg: TestAlgorithm) {
  if (alg === COSEALG.ML_DSA_44 || alg === COSEALG.ML_DSA_65 || alg === COSEALG.ML_DSA_87) {
    const keyTypes = {
      [COSEALG.ML_DSA_44]: "ml-dsa-44", [COSEALG.ML_DSA_65]: "ml-dsa-65", [COSEALG.ML_DSA_87]: "ml-dsa-87",
    } as const;
    const { privateKey, publicKey } = generateKeyPairSync(keyTypes[alg]);
    const jwk = publicKey.export({ format: "jwk" });
    if (!("pub" in jwk) || typeof jwk.pub !== "string") throw new Error("Test key is missing its AKP public key.");
    return { privateKey, cose: isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 7], [3, alg], [-1, Buffer.from(jwk.pub, "base64url")],
    ])) };
  }
  if (alg === COSEALG.EdDSA) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const { x } = publicKey.export({ format: "jwk" });
    if (!x) throw new Error("Test key is missing its Ed25519 public key.");
    return { privateKey, cose: isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 1], [3, alg], [-1, 6], [-2, Buffer.from(x, "base64url")],
    ])) };
  }
  if (alg === COSEALG.RS256) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" });
    if (!jwk.n || !jwk.e) throw new Error("Test key is missing RSA parameters.");
    return { privateKey, cose: isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 3], [3, alg], [-1, Buffer.from(jwk.n, "base64url")], [-2, Buffer.from(jwk.e, "base64url")],
    ])) };
  }
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new Error("Test key is missing coordinates.");
  return { privateKey, cose: isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, alg], [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")],
    [-3, Buffer.from(jwk.y, "base64url")],
  ])) };
}

export function authenticator(message = "Synthetic member/session/action-bound approval challenge", origin = "https://www.withmurph.ai", alg: TestAlgorithm = COSEALG.ES256) {
  const { privateKey, cose } = coseKey(alg);
  const id = randomBytes(32).toString("base64url");
  const credential: ApprovalPasskey = { id, publicKey: Buffer.from(cose).toString("base64url"), counter: 0 };

  function clientData(type: string, customMessage = message, customOrigin = origin, challenge = approvalWebAuthnChallenge(customMessage)) {
    return Buffer.from(JSON.stringify({
      type, challenge, origin: customOrigin, crossOrigin: false,
    }));
  }
  function authData(flags: number, counter: number) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([
      createHash("sha256").update(new URL(origin).hostname).digest(), Buffer.from([flags]), count,
    ]);
  }
  function assertion(options: { uv?: boolean; counter?: number; customMessage?: string; customOrigin?: string; challenge?: string } = {}): AuthenticationResponseJSON {
    const data = clientData("webauthn.get", options.customMessage, options.customOrigin, options.challenge);
    const auth = authData(options.uv === false ? 1 : 5, options.counter ?? 1);
    const signature = sign(alg === COSEALG.ES256 || alg === COSEALG.RS256 ? "sha256" : null, Buffer.concat([
      auth, createHash("sha256").update(data).digest(),
    ]), privateKey);
    return {
      id, rawId: id, type: "public-key", clientExtensionResults: {},
      response: {
        authenticatorData: auth.toString("base64url"),
        clientDataJSON: data.toString("base64url"),
        signature: signature.toString("base64url"),
      },
    };
  }
  function registration(uv = true, challenge?: string, registered = credential): RegistrationResponseJSON {
    const idBytes = Buffer.from(registered.id, "base64url");
    const length = Buffer.alloc(2);
    length.writeUInt16BE(idBytes.length);
    const auth = Buffer.concat([
      authData(uv ? 0x45 : 0x41, 0), Buffer.alloc(16), length, idBytes, Buffer.from(registered.publicKey, "base64url"),
    ]);
    const attestation = isoCBOR.encode(new Map<string, string | Map<string, never> | Uint8Array>([
      ["fmt", "none"], ["attStmt", new Map<string, never>()], ["authData", auth],
    ]));
    return {
      id: registered.id, rawId: registered.id, type: "public-key", clientExtensionResults: {},
      response: {
        attestationObject: Buffer.from(attestation).toString("base64url"),
        clientDataJSON: clientData("webauthn.create", message, origin, challenge).toString("base64url"),
      },
    };
  }
  return { assertion, credential, registration };
}


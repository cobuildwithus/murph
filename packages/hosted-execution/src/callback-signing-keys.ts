type AkpPublicJwk = { alg: "ML-DSA-65"; kty: "AKP"; pub: string };
type EcP256PublicJwk = { crv: "P-256"; kty: "EC"; x: string; y: string };
type CallbackPublicJwk = AkpPublicJwk | EcP256PublicJwk;
type CallbackPrivateJwk = (AkpPublicJwk & { priv: string }) | (EcP256PublicJwk & { d: string });

export type CallbackVerificationKey =
  | { alg: "ML-DSA-65"; jwk: AkpPublicJwk }
  | { alg: "ES256"; jwk: EcP256PublicJwk };

const akpPrivateFields = new Set(["kty", "alg", "pub", "priv", "ext", "key_ops"]);

const algorithms = {
  "ML-DSA-65": { import: "ML-DSA-65", signature: "ML-DSA-65", bytes: 3309 },
  ES256: {
    import: { name: "ECDSA", namedCurve: "P-256" },
    signature: { name: "ECDSA", hash: "SHA-256" },
    bytes: 64,
  },
} as const;

type SigningKey = { alg: CallbackVerificationKey["alg"]; key: CryptoKey };
const privateKeyCache = new Map<string, Promise<SigningKey>>();
const publicKeyCache = new Map<string, Promise<CryptoKey>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeCanonicalBase64Url(value: unknown, byteLength: number) {
  if (typeof value !== "string" || value.length !== Math.ceil(byteLength * 4 / 3)) {
    return null;
  }
  const bytes = Buffer.from(value, "base64url");
  return bytes.byteLength === byteLength && bytes.toString("base64url") === value ? bytes : null;
}

function isP256Field(value: unknown): value is string {
  return decodeCanonicalBase64Url(value, 32) !== null;
}

function readPublicMaterial(value: Record<string, unknown>, label: string): CallbackPublicJwk {
  if (value.kty === "AKP") {
    if (value.alg !== "ML-DSA-65" || typeof value.pub !== "string"
      || !decodeCanonicalBase64Url(value.pub, 1952)) {
      throw new TypeError(`${label} must contain an ML-DSA-65 public key.`);
    }
    return { alg: value.alg, kty: value.kty, pub: value.pub };
  }
  if (value.kty !== "EC" || value.crv !== "P-256"
    || !isP256Field(value.x) || !isP256Field(value.y)) {
    throw new TypeError(`${label} must be an ML-DSA-65 or EC P-256 JWK.`);
  }
  if ("alg" in value && value.alg !== "ES256") {
    throw new TypeError(`${label} must use ES256.`);
  }
  return { crv: value.crv, kty: value.kty, x: value.x, y: value.y };
}

export function parseCallbackKeyJsonObject(json: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new TypeError(`${label} must be valid JSON.`);
  }
  if (!isRecord(value)) {
    throw new TypeError(`${label} must be a JSON object.`);
  }
  return value;
}

export function parsePrivateCallbackSigningJwk(
  json: string,
  label = "HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK",
): CallbackPrivateJwk {
  const value = parseCallbackKeyJsonObject(json, label);
  const jwk = readPublicMaterial(value, label);
  if (jwk.kty === "AKP") {
    if (typeof value.priv !== "string" || !decodeCanonicalBase64Url(value.priv, 32)
      || Object.keys(value).some((key) => !akpPrivateFields.has(key))) {
      throw new TypeError(`${label} must be an ML-DSA-65 private JWK.`);
    }
    return { ...jwk, priv: value.priv };
  }
  if (!isP256Field(value.d)) {
    throw new TypeError(`${label} must be an EC P-256 private JWK.`);
  }
  return { ...jwk, d: value.d };
}

export function toPublicCallbackSigningJwk(jwk: CallbackPrivateJwk): CallbackPublicJwk {
  return jwk.kty === "AKP"
    ? { alg: jwk.alg, kty: jwk.kty, pub: jwk.pub }
    : { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

export function parseCallbackVerificationKey(value: unknown, label: string): CallbackVerificationKey {
  if (!isRecord(value)) throw new TypeError(`${label} must be a public JWK.`);
  if ("priv" in value || "d" in value) {
    throw new TypeError(`${label} must not include a private key component.`);
  }
  const jwk = readPublicMaterial(value, label);
  if (jwk.kty === "AKP") return { alg: jwk.alg, jwk };
  return { alg: "ES256", jwk };
}

export function parseCallbackPublicKeyring(entries: Record<string, unknown>): Map<string, CallbackVerificationKey> {
  const label = "HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON";
  const keyring = new Map<string, CallbackVerificationKey>();
  for (const [rawId, value] of Object.entries(entries)) {
    const id = rawId.trim();
    if (!id) throw new TypeError(`${label} contains a blank key id.`);
    if (keyring.has(id)) throw new TypeError(`${label} contains a duplicate key id.`);
    keyring.set(id, parseCallbackVerificationKey(value, `${label}.${id}`));
  }
  return keyring;
}

export function readCallbackVerificationKeyring(
  currentKeyId: string,
  currentKey: CallbackVerificationKey,
  publicKeyringJson: string | null | undefined,
): ReadonlyMap<string, CallbackVerificationKey> {
  const entries = publicKeyringJson
    ? parseCallbackKeyJsonObject(publicKeyringJson, "HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON")
    : {};
  const keyring = parseCallbackPublicKeyring(entries);
  const configured = keyring.get(currentKeyId);
  if (configured && JSON.stringify(configured) !== JSON.stringify(currentKey)) {
    throw new TypeError(`HOSTED_WEB_CALLBACK_SIGNING_KEY_ID ${currentKeyId} must match the active public JWK.`);
  }
  keyring.set(currentKeyId, currentKey);
  const keyIdsByMaterial = new Map<string, string>();
  for (const [id, entry] of keyring) {
    const material = JSON.stringify(entry);
    const existingId = keyIdsByMaterial.get(material);
    if (existingId && existingId !== id) {
      throw new TypeError(`HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON reuses the same public key under ${existingId} and ${id}.`);
    }
    keyIdsByMaterial.set(material, id);
  }
  return keyring;
}

function cacheImportedKey<T>(
  cache: Map<string, Promise<T>>,
  cacheKey: string,
  load: () => Promise<T>,
): Promise<T> {
  const existing = cache.get(cacheKey);
  if (existing) return existing;
  const key = load().catch((error: unknown) => {
    cache.delete(cacheKey);
    throw error;
  });
  cache.set(cacheKey, key);
  return key;
}

export async function signCallbackPayload(privateKeyJwkJson: string, payload: ArrayBuffer) {
  const { alg, key } = await cacheImportedKey(privateKeyCache, privateKeyJwkJson, async () => {
    const jwk = parsePrivateCallbackSigningJwk(privateKeyJwkJson);
    const alg = jwk.kty === "AKP" ? jwk.alg : "ES256";
    const key = await crypto.subtle.importKey(
      "jwk", { ...jwk, ext: true, key_ops: ["sign"] }, algorithms[alg].import, false, ["sign"],
    );
    return { alg, key } satisfies SigningKey;
  });
  return crypto.subtle.sign(algorithms[alg].signature, key, payload);
}

export function decodeCallbackSignature(signature: string | null, alg: CallbackVerificationKey["alg"]) {
  return decodeCanonicalBase64Url(signature, algorithms[alg].bytes);
}

export async function verifyCallbackSignature(
  trustedKey: CallbackVerificationKey,
  signature: Uint8Array<ArrayBuffer>,
  payload: ArrayBuffer,
): Promise<boolean> {
  const algorithm = algorithms[trustedKey.alg];
  const key = await cacheImportedKey(publicKeyCache, JSON.stringify(trustedKey), () => crypto.subtle.importKey(
    "jwk", { ...trustedKey.jwk, ext: true, key_ops: ["verify"] }, algorithm.import, false, ["verify"],
  ));
  return crypto.subtle.verify(algorithm.signature, key, signature, payload);
}

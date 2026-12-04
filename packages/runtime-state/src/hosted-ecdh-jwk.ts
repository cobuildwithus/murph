import { ContractValidationError } from "@murphai/contracts/validation-error";

export interface HostedUserRecipientPublicKeyJwk {
  crv: "P-256";
  ext?: boolean;
  key_ops?: string[];
  kty: "EC";
  x: string;
  y: string;
}

export interface HostedUserRecipientPrivateKeyJwk extends HostedUserRecipientPublicKeyJwk {
  d: string;
}

export interface HostedMlKem768PublicJwk {
  ext?: boolean;
  key_ops?: string[];
  alg: "ML-KEM-768";
  kty: "AKP";
  pub: string;
}

export type HostedRecipientPublicJwk = HostedMlKem768PublicJwk | HostedUserRecipientPublicKeyJwk;
export type HostedRecipientPrivateJwk =
  | (HostedMlKem768PublicJwk & { priv: string })
  | HostedUserRecipientPrivateKeyJwk;

export function parseHostedRecipientPublicJwk(value: unknown, label = "Hosted recipient public JWK"): HostedRecipientPublicJwk {
  const record = requireRecord(value, label);
  // workerd exports optional JWK members with value undefined. JSON omits them.
  if (record.priv !== undefined || record.d !== undefined) {
    throw new ContractValidationError(`${label} must not include private key material.`);
  }
  return record.kty === "AKP" ? parseMlKemPublicMaterial(record, label) : parseHostedUserRecipientPublicKeyJwk(record, label);
}

export function parseHostedRecipientPrivateJwk(value: unknown, label = "Hosted recipient private JWK"): HostedRecipientPrivateJwk {
  const record = requireRecord(value, label);
  if (record.kty === "AKP") {
    if (record.d !== undefined) throw new ContractValidationError(`${label} must not include d.`);
    return {
      ...parseMlKemPublicMaterial(record, label),
      priv: requireCanonicalBase64Url(record.priv, 64, `${label}.priv`),
    };
  }
  if (record.priv !== undefined) throw new ContractValidationError(`${label} must not include priv.`);
  return parseHostedUserRecipientPrivateKeyJwk(record, label);
}

export function hostedRecipientPublicMaterial(jwk: HostedRecipientPublicJwk): HostedRecipientPublicJwk {
  return jwk.kty === "AKP"
    ? { kty: jwk.kty, alg: jwk.alg, pub: jwk.pub }
    : { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

function parseMlKemPublicMaterial(record: Record<string, unknown>, label: string): HostedMlKem768PublicJwk {
  if (record.alg !== "ML-KEM-768") throw new ContractValidationError(`${label} must use ML-KEM-768.`);
  return {
    ...readJwkOptions(record, label),
    kty: "AKP",
    alg: record.alg,
    pub: requireCanonicalBase64Url(record.pub, 1184, `${label}.pub`),
  };
}

function requireCanonicalBase64Url(value: unknown, bytes: number, label: string): string {
  const chars = Math.ceil(bytes * 8 / 6);
  if (typeof value === "string" && value.length === chars && /^[A-Za-z0-9_-]+$/u.test(value)) {
    // Unused low bits in the final sextet are zero in canonical unpadded base64url.
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(value.charAt(chars - 1));
    const unusedBits = chars * 6 - bytes * 8;
    if ((last & ((1 << unusedBits) - 1)) === 0) return value;
  }
  throw new ContractValidationError(`${label} must contain ${bytes} canonical base64url bytes.`);
}

export async function generateHostedUserRecipientKeyPair(): Promise<{
  privateKeyJwk: HostedUserRecipientPrivateKeyJwk;
  publicKeyJwk: HostedUserRecipientPublicKeyJwk;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "ECDH",
      namedCurve: "P-256",
    },
    true,
    ["deriveBits"],
  );

  return {
    privateKeyJwk: parseHostedUserRecipientPrivateKeyJwk(
      await crypto.subtle.exportKey("jwk", keyPair.privateKey),
      "Hosted user recipient private key",
    ),
    publicKeyJwk: parseHostedUserRecipientPublicKeyJwk(
      await crypto.subtle.exportKey("jwk", keyPair.publicKey),
      "Hosted user recipient public key",
    ),
  };
}

export function parseHostedUserRecipientPublicKeyJwk(
  value: unknown,
  label = "Hosted user recipient public key",
): HostedUserRecipientPublicKeyJwk {
  const record = requireRecord(value, label);
  const kty = requireString(record.kty, `${label}.kty`);
  const crv = requireString(record.crv, `${label}.crv`);

  if (kty !== "EC" || crv !== "P-256") {
    throw new ContractValidationError(`${label} must be an EC P-256 public JWK.`);
  }

  return {
    crv: "P-256",
    ...readJwkOptions(record, label),
    kty: "EC",
    x: requireString(record.x, `${label}.x`),
    y: requireString(record.y, `${label}.y`),
  };
}

export function parseHostedUserRecipientPrivateKeyJwk(
  value: unknown,
  label = "Hosted user recipient private key",
): HostedUserRecipientPrivateKeyJwk {
  const publicKey = parseHostedUserRecipientPublicKeyJwk(value, label);
  const record = requireRecord(value, label);

  return {
    ...publicKey,
    d: requireString(record.d, `${label}.d`),
  };
}

function readJwkOptions(record: Record<string, unknown>, label: string) {
  if (record.use !== undefined && record.use !== "enc") {
    throw new ContractValidationError(`${label}.use must be enc.`);
  }
  return {
    ...(record.ext === undefined ? {} : { ext: requireBoolean(record.ext, `${label}.ext`) }),
    ...(record.key_ops === undefined ? {} : {
      key_ops: readArray(record.key_ops, `${label}.key_ops`).map((entry, index) =>
        requireString(entry, `${label}.key_ops[${index}]`)
      ),
    }),
  };
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an object.`);
  }

  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ContractValidationError(`${label} must be a non-empty string.`);
  }

  return value;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new ContractValidationError(`${label} must be a boolean.`);
  }

  return value;
}

function readArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an array.`);
  }

  return value;
}

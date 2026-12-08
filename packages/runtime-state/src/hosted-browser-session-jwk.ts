import type { webcrypto } from "node:crypto";

import { ContractValidationError } from "@murphai/contracts/validation-error";
import {
  parseHostedUserRecipientPrivateKeyJwk,
  parseHostedUserRecipientPublicKeyJwk,
  type HostedUserRecipientPrivateKeyJwk,
  type HostedUserRecipientPublicKeyJwk,
} from "./hosted-ecdh-jwk.ts";

export interface HostedMlKem768PublicKeyJwk {
  kty: "AKP";
  alg: "ML-KEM-768";
  pub: string;
  ext?: boolean;
  key_ops?: string[];
}

interface HostedMlKem768PrivateKeyJwk extends HostedMlKem768PublicKeyJwk {
  priv: string;
}

export type HostedBrowserSessionPublicKeyJwk = HostedUserRecipientPublicKeyJwk | HostedMlKem768PublicKeyJwk;
export type HostedBrowserSessionPrivateKeyJwk = HostedUserRecipientPrivateKeyJwk | HostedMlKem768PrivateKeyJwk;

const ML_KEM = "ML-KEM-768";
const jwkMetadata = ["alg", "kty", "ext", "key_ops", "kid", "use"];

function readJwk(value: unknown, label: string, fields: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be a JWK object.`);
  }
  if (Object.keys(value).some(field => !fields.includes(field) && !jwkMetadata.includes(field))) {
    throw new ContractValidationError(`${label} contains unexpected JWK fields.`);
  }
  return value as Record<string, unknown>;
}

function readMlKemKeyBytes(value: unknown, length: number, label: string): string {
  if (typeof value !== "string" || value.length !== Math.ceil(length * 4 / 3)
    || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new ContractValidationError(`${label} must encode ${length} bytes as base64url.`);
  }
  return value;
}

function mlKemJwk(
  record: Record<string, unknown>,
  usage: "encapsulateBits" | "decapsulateBits",
  label: string,
): HostedMlKem768PublicKeyJwk {
  if (record.kty !== "AKP" || record.alg !== ML_KEM) {
    throw new ContractValidationError(`${label} must be an ML-KEM-768 AKP JWK.`);
  }
  if ("use" in record && record.use !== "enc") {
    throw new ContractValidationError(`${label}.use must be enc.`);
  }
  if (record.ext !== undefined && typeof record.ext !== "boolean") {
    throw new ContractValidationError(`${label}.ext must be a boolean.`);
  }
  const otherUsage = usage === "encapsulateBits" ? "encapsulateKey" : "decapsulateKey";
  if (record.key_ops !== undefined && (
    !Array.isArray(record.key_ops) || !record.key_ops.includes(usage)
    || record.key_ops.some(op => op !== usage && op !== otherUsage)
  )) {
    throw new ContractValidationError(`${label}.key_ops must permit ${usage}.`);
  }
  return {
    kty: "AKP",
    alg: ML_KEM,
    pub: readMlKemKeyBytes(record.pub, 1184, `${label}.pub`),
    ...(record.ext === undefined ? {} : { ext: record.ext }),
    ...(record.key_ops === undefined ? {} : { key_ops: record.key_ops }),
  };
}

function isAkp(value: unknown): boolean {
  return typeof value === "object" && value !== null && "kty" in value && value.kty === "AKP";
}

function readEcJwk(value: unknown, label: string, fields: readonly string[]) {
  const record = readJwk(value, label, fields);
  if (record.alg !== undefined && record.alg !== "ECDH-ES") {
    throw new ContractValidationError(`${label} must use ECDH.`);
  }
  if (Array.isArray(record.key_ops) && record.key_ops.some(op => op !== "deriveBits" && op !== "deriveKey")) {
    throw new ContractValidationError(`${label}.key_ops must contain only ECDH usages.`);
  }
  return record;
}

export function parseHostedBrowserSessionPublicKeyJwk(
  value: unknown, label = "Hosted browser session public key",
): HostedBrowserSessionPublicKeyJwk {
  return isAkp(value)
    ? mlKemJwk(readJwk(value, label, ["pub"]), "encapsulateBits", label)
    : parseHostedUserRecipientPublicKeyJwk(readEcJwk(value, label, ["crv", "x", "y"]), label);
}

export function parseHostedBrowserSessionPrivateKeyJwk(
  value: unknown, label = "Hosted browser session private key",
): HostedBrowserSessionPrivateKeyJwk {
  if (isAkp(value)) {
    const record = readJwk(value, label, ["pub", "priv"]);
    return {
      ...mlKemJwk(record, "decapsulateBits", label),
      priv: readMlKemKeyBytes(record.priv, 64, `${label}.priv`),
    };
  }
  return parseHostedUserRecipientPrivateKeyJwk(readEcJwk(value, label, ["crv", "x", "y", "d"]), label);
}

// The DOM declarations omit the modern WebCrypto operations. All three runtimes use global subtle.
export function nativeMlKemSubtle(): webcrypto.SubtleCrypto {
  return crypto.subtle as webcrypto.SubtleCrypto;
}

export async function tryGenerateHostedUserRecipientMlKem768KeyPair() {
  const subtle = nativeMlKemSubtle();
  if (typeof subtle.decapsulateBits !== "function") return null;
  let keys: webcrypto.CryptoKeyPair | webcrypto.CryptoKey;
  try {
    keys = await subtle.generateKey(ML_KEM, true, ["encapsulateBits", "decapsulateBits"]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotSupportedError") return null;
    throw error;
  }
  if (!("privateKey" in keys)) throw new TypeError("ML-KEM-768 did not generate a key pair.");
  const label = "Hosted ML-KEM-768 recipient";
  const publicKeyJwk = parseHostedBrowserSessionPublicKeyJwk(await subtle.exportKey("jwk", keys.publicKey), label);
  const privateKeyJwk = parseHostedBrowserSessionPrivateKeyJwk(await subtle.exportKey("jwk", keys.privateKey), label);
  if (publicKeyJwk.kty !== "AKP" || privateKeyJwk.kty !== "AKP") {
    throw new TypeError("Expected an ML-KEM-768 key pair.");
  }
  return { privateKeyJwk, publicKeyJwk };
}

export async function generateHostedUserRecipientMlKem768KeyPair() {
  const keys = await tryGenerateHostedUserRecipientMlKem768KeyPair();
  if (!keys) throw new DOMException("Native ML-KEM-768 is unavailable.", "NotSupportedError");
  return keys;
}

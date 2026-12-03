import { ContractValidationError } from "@murphai/contracts/validation-error";
import {
  nativeMlKemSubtle,
  parseHostedBrowserSessionPrivateKeyJwk,
  parseHostedBrowserSessionPublicKeyJwk,
  type HostedBrowserSessionPrivateKeyJwk,
  type HostedBrowserSessionPublicKeyJwk,
} from "./hosted-browser-session-jwk.ts";
import type { HostedUserRecipientPublicKeyJwk } from "./hosted-ecdh-jwk.ts";

const encoder = new TextEncoder();
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const HOSTED_BROWSER_SESSION_KEY_BYTES = 32;
const KEM_CIPHERTEXT_BYTES = 1088;

export const HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA = "murph.hosted-browser-session-key-envelope.v1";
export const HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2 = "murph.hosted-browser-session-key.v2";
export const HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND = "browser-session";
const KEM_KIND = "ml-kem-768-hkdf-sha256-aes-256-gcm";

interface SessionContext {
  createdAt: string;
  keyId: string;
  purpose: "browser-vault-replica";
  userId: string;
}

interface WrappedKey {
  ciphertext: string;
  iv: string;
  keyId: string;
}

export interface HostedBrowserSessionWrappedKeyRecipient extends WrappedKey {
  ephemeralPublicKeyJwk: HostedUserRecipientPublicKeyJwk;
  kind: typeof HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND;
}

interface KemRecipient extends WrappedKey {
  kemCiphertext: string;
  kind: typeof KEM_KIND;
}

export type HostedBrowserSessionKeyEnvelope = SessionContext & (
  | { schema: typeof HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA; recipients: HostedBrowserSessionWrappedKeyRecipient[] }
  | { schema: typeof HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2; recipients: KemRecipient[] }
);

function sessionKeyAad(context: SessionContext, kemCiphertext?: string) {
  const { keyId, purpose, userId } = context;
  // The v1 field order is part of the existing wire format.
  return encoder.encode(JSON.stringify(kemCiphertext === undefined ? { keyId, purpose, userId } : {
    schema: HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2, kind: KEM_KIND,
    createdAt: context.createdAt, keyId, purpose, userId, kemCiphertext,
  }));
}

async function deriveWrappingKey(secret: ArrayBuffer, info: Uint8Array<ArrayBuffer>, version: "v1" | "v2") {
  const hkdf = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  // Node limits HKDF info to 1024 bytes. The v2 transcript includes the full encapsulation.
  const hkdfInfo = version === "v2" ? await crypto.subtle.digest("SHA-256", info) : info;
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", info: hkdfInfo,
    salt: encoder.encode(`murph.cloudflare.hosted.browser-session-key.wrap.${version}`),
  }, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encryptSessionKey(secret: ArrayBuffer, data: Uint8Array, context: SessionContext, kemCiphertext?: string) {
  const additionalData = sessionKeyAad(context, kemCiphertext);
  const key = await deriveWrappingKey(secret, additionalData, kemCiphertext === undefined ? "v1" : "v2");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", additionalData, iv }, key, toArrayBuffer(data));
  return { iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)), keyId: context.keyId };
}

export async function wrapHostedBrowserSessionKey(input: Omit<SessionContext, "createdAt"> & {
  keyBytes: Uint8Array;
  publicKeyJwk: HostedBrowserSessionPublicKeyJwk;
}): Promise<HostedBrowserSessionKeyEnvelope> {
  const keyBytes = requireSessionKeyBytes(input.keyBytes, "Hosted browser session key");
  const jwk = parseHostedBrowserSessionPublicKeyJwk(input.publicKeyJwk);
  const { keyId, purpose, userId } = input;
  const context = { createdAt: new Date().toISOString(), keyId, purpose, userId };
  if (jwk.kty === "AKP") {
    const subtle = nativeMlKemSubtle();
    const publicKey = await subtle.importKey("jwk", jwk, jwk.alg, false, ["encapsulateBits"]);
    const { ciphertext, sharedKey } = await subtle.encapsulateBits(jwk.alg, publicKey);
    try {
      if (ciphertext.byteLength !== KEM_CIPHERTEXT_BYTES) throw new TypeError("Invalid ML-KEM-768 ciphertext length.");
      const kemCiphertext = encodeBase64(new Uint8Array(ciphertext));
      const wrapped = await encryptSessionKey(sharedKey, keyBytes, context, kemCiphertext);
      return {
        ...context,
        schema: HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2,
        recipients: [{ ...wrapped, kind: KEM_KIND, kemCiphertext }],
      };
    } finally {
      new Uint8Array(sharedKey).fill(0);
    }
  }

  const publicKey = await crypto.subtle.importKey("jwk", jwk, ECDH, false, []);
  const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
  const ephemeralPublicKeyJwk = parseEcPublicKey(await crypto.subtle.exportKey("jwk", pair.publicKey), "Ephemeral public key");
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, pair.privateKey, 256);
  try {
    const wrapped = await encryptSessionKey(secret, keyBytes, context);
    return {
      ...context,
      schema: HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA,
      recipients: [{ ...wrapped, kind: HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND, ephemeralPublicKeyJwk }],
    };
  } finally {
    new Uint8Array(secret).fill(0);
  }
}

export async function unwrapHostedBrowserSessionKey(input: {
  envelope: HostedBrowserSessionKeyEnvelope;
  recipientPrivateKeyJwk: HostedBrowserSessionPrivateKeyJwk;
}): Promise<Uint8Array> {
  const envelope = parseHostedBrowserSessionKeyEnvelope(input.envelope);
  const recipient = envelope.recipients[0];
  if (!recipient) throw new Error("Hosted browser session key envelope is missing a browser-session recipient.");
  if (recipient.keyId !== envelope.keyId) throw new ContractValidationError("Hosted browser session recipient keyId mismatch.");
  const jwk = parseHostedBrowserSessionPrivateKeyJwk(input.recipientPrivateKeyJwk);
  let secret: ArrayBuffer;
  let kemCiphertext: string | undefined;
  if (recipient.kind === KEM_KIND && jwk.kty === "AKP") {
    const subtle = nativeMlKemSubtle();
    const privateKey = await subtle.importKey("jwk", jwk, jwk.alg, false, ["decapsulateBits"]);
    kemCiphertext = recipient.kemCiphertext;
    secret = await subtle.decapsulateBits(jwk.alg, privateKey, toArrayBuffer(decodeBase64(kemCiphertext)));
  } else if (recipient.kind === HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND && jwk.kty === "EC") {
    const privateKey = await crypto.subtle.importKey("jwk", jwk, ECDH, false, ["deriveBits"]);
    const publicKey = await crypto.subtle.importKey("jwk", recipient.ephemeralPublicKeyJwk, ECDH, false, []);
    secret = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
  } else {
    throw new ContractValidationError("Hosted browser session private key algorithm does not match the envelope.");
  }
  try {
    const additionalData = sessionKeyAad(envelope, kemCiphertext);
    const key = await deriveWrappingKey(secret, additionalData, kemCiphertext === undefined ? "v1" : "v2");
    const plaintext = await crypto.subtle.decrypt({
      name: "AES-GCM", additionalData, iv: toArrayBuffer(decodeBase64(recipient.iv)),
    }, key, toArrayBuffer(decodeBase64(recipient.ciphertext)));
    return requireSessionKeyBytes(new Uint8Array(plaintext), "Hosted browser session key");
  } finally {
    new Uint8Array(secret).fill(0);
  }
}

export function parseHostedBrowserSessionKeyEnvelope(
  value: unknown, label = "Hosted browser session key envelope",
): HostedBrowserSessionKeyEnvelope {
  const record = requireRecord(value, label);
  const { schema, purpose } = record;
  if (purpose !== "browser-vault-replica") throw new ContractValidationError(`${label}.purpose must be browser-vault-replica.`);
  const context: SessionContext = {
    createdAt: requireString(record.createdAt, `${label}.createdAt`),
    keyId: requireString(record.keyId, `${label}.keyId`), purpose,
    userId: requireString(record.userId, `${label}.userId`),
  };
  const entries = readArray(record.recipients, `${label}.recipients`);
  if (schema === HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2) {
    if (entries.length !== 1) throw new ContractValidationError(`${label} must have one ML-KEM recipient.`);
    const recipient = requireRecord(entries[0], `${label}.recipients[0]`);
    if (recipient.kind !== KEM_KIND || "ephemeralPublicKeyJwk" in recipient || recipient.keyId !== context.keyId) {
      throw new ContractValidationError(`${label} has an invalid ML-KEM recipient.`);
    }
    return {
      ...context,
      schema,
      recipients: [{
        keyId: context.keyId,
        kind: KEM_KIND,
        iv: readFixedBase64(recipient.iv, 12, `${label}.iv`),
        ciphertext: readFixedBase64(recipient.ciphertext, 48, `${label}.ciphertext`),
        kemCiphertext: readFixedBase64(recipient.kemCiphertext, KEM_CIPHERTEXT_BYTES, `${label}.kemCiphertext`),
      }],
    };
  }
  if (schema !== HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA) throw new ContractValidationError(`${label}.schema is unsupported.`);
  const recipients = entries.map((entry, index): HostedBrowserSessionWrappedKeyRecipient => {
    const path = `${label}.recipients[${index}]`;
    const recipient = requireRecord(entry, path);
    if (recipient.kind !== HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND || "kemCiphertext" in recipient) {
      throw new ContractValidationError(`${path}.kind must be browser-session.`);
    }
    return {
      ciphertext: readFixedBase64(recipient.ciphertext, 48, `${path}.ciphertext`),
      ephemeralPublicKeyJwk: parseEcPublicKey(recipient.ephemeralPublicKeyJwk, `${path}.ephemeralPublicKeyJwk`),
      iv: readFixedBase64(recipient.iv, 12, `${path}.iv`),
      keyId: requireString(recipient.keyId, `${path}.keyId`),
      kind: HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND,
    };
  });
  return { ...context, schema, recipients };
}

function parseEcPublicKey(value: unknown, label: string) {
  const jwk = parseHostedBrowserSessionPublicKeyJwk(value, label);
  if (jwk.kty !== "EC") throw new ContractValidationError(`${label} must be an EC P-256 public JWK.`);
  // Each 32-byte coordinate ends in four data bits and two zero padding bits.
  for (const coordinate of ["x", "y"] as const) {
    if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(jwk[coordinate])) {
      throw new ContractValidationError(`${label}.${coordinate} must encode 32 bytes as canonical base64url.`);
    }
  }
  return jwk;
}

function readFixedBase64(value: unknown, bytes: number, label: string): string {
  if (typeof value === "string" && value.length === 4 * Math.ceil(bytes / 3)) {
    try {
      const binary = atob(value);
      if (binary.length === bytes && btoa(binary) === value) return value;
    } catch { /* Invalid base64. */ }
  }
  throw new ContractValidationError(`${label} must encode ${bytes} bytes as base64.`);
}

function requireSessionKeyBytes(value: Uint8Array, label: string): Uint8Array {
  if (value.byteLength !== HOSTED_BROWSER_SESSION_KEY_BYTES) {
    throw new TypeError(`${label} must be ${HOSTED_BROWSER_SESSION_KEY_BYTES} bytes.`);
  }

  return value;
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

function readArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an array.`);
  }

  return value.slice();
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

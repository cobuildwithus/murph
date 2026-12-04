import { ContractValidationError } from "@murphai/contracts/validation-error";
import type { webcrypto } from "node:crypto";
import {
  parseHostedRecipientPrivateJwk,
  parseHostedRecipientPublicJwk,
  type HostedRecipientPrivateJwk,
  type HostedRecipientPublicJwk,
} from "./hosted-ecdh-jwk.ts";

const HOSTED_ML_KEM_WRAP_KIND = "ml-kem-768-hkdf-sha256-aes-256-gcm";
const HOSTED_ML_KEM_WRAP_SALT = new TextEncoder().encode("murph.hosted-domain-root-mlkem768-wrap.v1");
const HOSTED_ML_KEM_CIPHERTEXT_BYTES = 1088;
const HOSTED_DOMAIN_ROOT_KEY_BYTES = 32;
const HOSTED_SECURE_BOX_IV_BYTES = 12;
const HOSTED_ECDH_WRAP_IV_BYTES = 12;
const HOSTED_SECURE_BOX_HKDF_SALT = toArrayBuffer(
  utf8("murph.hosted-domain-secure-box.v1"),
);
const HOSTED_ECDH_WRAP_HKDF_SALT = toArrayBuffer(
  utf8("murph.hosted-domain-root-ecdh-wrap.v1"),
);

export const HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA =
  "murph.hosted-domain-root-key-envelope.v1";
export const HOSTED_SECURE_BOX_ENVELOPE_SCHEMA = "murph.hosted-secure-box.v1";

export const HOSTED_CRYPTO_DOMAINS = [
  "control",
  "device",
  "ingress",
  "runtime",
] as const;

export type HostedCryptoDomain = (typeof HOSTED_CRYPTO_DOMAINS)[number];

export const HOSTED_CRYPTO_LANES = [
  "hosted-member-private-field",
  "clinical-records-oauth",
  "clinical-records-page-cursor",
  "clinical-records-patient-id",
  "clinical-records-token",
  "device-sync-token",
  "device-sync-provider-application",
  "device-sync-external-account-id",
  "device-sync-payload",
  "device-webhook-transport",
  "mailbox-payload",
  "email-raw",
  "apple-health-clinical",
  "meal-photo",
  "bundle",
  "workspace-snapshot",
  "artifact",
  "runner-secrets",
  "browser-vault-replica",
] as const;

export type HostedCryptoLane = (typeof HOSTED_CRYPTO_LANES)[number];

export const HOSTED_CRYPTO_LANE_DOMAINS: Record<
  HostedCryptoLane,
  HostedCryptoDomain
> = {
  artifact: "runtime",
  "browser-vault-replica": "runtime",
  bundle: "runtime",
  "clinical-records-oauth": "control",
  "clinical-records-page-cursor": "device",
  "clinical-records-patient-id": "device",
  "clinical-records-token": "device",
  "device-sync-external-account-id": "device",
  "device-sync-payload": "device",
  "device-sync-provider-application": "device",
  "device-sync-token": "device",
  "device-webhook-transport": "ingress",
  "email-raw": "ingress",
  "hosted-member-private-field": "control",
  "mailbox-payload": "ingress",
  "apple-health-clinical": "ingress",
  "meal-photo": "ingress",
  "runner-secrets": "runtime",
  "workspace-snapshot": "runtime",
};

export const HOSTED_CRYPTO_KMS_RECIPIENT_KINDS = [
  "web-control-kms",
  "web-device-kms",
  "web-ingress-kms",
] as const;

export type HostedCryptoKmsRecipientKind =
  (typeof HOSTED_CRYPTO_KMS_RECIPIENT_KINDS)[number];

export const HOSTED_CRYPTO_ECDH_RECIPIENT_KINDS = [
  "cloudflare-automation-secret",
  "tee-runtime-attested",
  "recovery-offline",
] as const;

export type HostedCryptoEcdhRecipientKind =
  (typeof HOSTED_CRYPTO_ECDH_RECIPIENT_KINDS)[number];

export type HostedCryptoRecipientKind =
  | HostedCryptoKmsRecipientKind
  | HostedCryptoEcdhRecipientKind;

export const HOSTED_CRYPTO_DOMAIN_RECIPIENT_KINDS: Record<
  HostedCryptoDomain,
  readonly HostedCryptoRecipientKind[]
> = {
  control: ["web-control-kms", "recovery-offline"],
  device: ["web-device-kms", "recovery-offline"],
  ingress: [
    "web-ingress-kms",
    "cloudflare-automation-secret",
    "tee-runtime-attested",
    "recovery-offline",
  ],
  runtime: ["cloudflare-automation-secret", "tee-runtime-attested", "recovery-offline"],
} as const;

export function isHostedCryptoRecipientAllowedForDomain(input: {
  domain: HostedCryptoDomain;
  recipient: HostedCryptoRecipientKind;
}): boolean {
  return HOSTED_CRYPTO_DOMAIN_RECIPIENT_KINDS[input.domain].includes(input.recipient);
}

export interface HostedGcpKmsWrappedDomainRootKey {
  additionalAuthenticatedData: string;
  ciphertextBlob: string;
  encryptionContext: Record<string, string>;
  kind: "gcp-kms";
  kmsKeyName: string;
  recipient: HostedCryptoKmsRecipientKind;
}

export interface HostedEcdhWrappedDomainRootKey {
  ciphertext: string;
  encryptionContext: Record<string, string>;
  ephemeralPublicJwk: JsonWebKey;
  iv: string;
  kind: "p256-ecdh-aesgcm";
  recipient: HostedCryptoEcdhRecipientKind;
  recipientKeyId: string;
  teePolicyId?: string;
}

export interface HostedMlKem768WrappedDomainRootKey {
  ciphertext: string;
  encryptionContext: Record<string, string>;
  iv: string;
  kemCiphertext: string;
  kind: typeof HOSTED_ML_KEM_WRAP_KIND;
  recipient: HostedCryptoEcdhRecipientKind;
  recipientKeyId: string;
  teePolicyId?: string;
}

export type HostedRecipientWrappedDomainRootKey = HostedEcdhWrappedDomainRootKey | HostedMlKem768WrappedDomainRootKey;
export type HostedDomainRootKeyWrap = HostedGcpKmsWrappedDomainRootKey | HostedRecipientWrappedDomainRootKey;

export interface HostedDomainRootKeyEnvelopeBodyV1 {
  createdAt: string;
  domain: HostedCryptoDomain;
  generation: number;
  rootKeyId: string;
  schema: typeof HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA;
  updatedAt: string;
  userId: string;
  wraps: HostedDomainRootKeyWrap[];
}

export interface HostedDomainRootKeyAuthoritySignatureV1 {
  alg: "GCP-KMS-EC-P256-SHA256" | "GCP-KMS-ML-DSA-65";
  keyVersionName: string;
  signedAt: string;
  signature: string;
}

export interface HostedDomainRootKeyEnvelopeV1
  extends HostedDomainRootKeyEnvelopeBodyV1 {
  authoritySignature: HostedDomainRootKeyAuthoritySignatureV1;
}

export interface HostedSecureBoxEnvelopeV1 {
  alg: "AES-256-GCM-HKDF-SHA256";
  ciphertext: string;
  domain: HostedCryptoDomain;
  iv: string;
  lane: HostedCryptoLane;
  rootKeyId: string;
  schema: typeof HOSTED_SECURE_BOX_ENVELOPE_SCHEMA;
  scope: string;
}

export interface HostedSecureBoxAadFields {
  domain: HostedCryptoDomain;
  field?: string | null;
  lane: HostedCryptoLane;
  objectKey?: string | null;
  purpose: string;
  rowId?: string | null;
  scope: string;
  sequence?: bigint | number | string | null;
  table?: string | null;
  tenant?: "murph-hosted";
  userId: string;
}

export interface HostedDomainRootWrapContextInput {
  domain: HostedCryptoDomain;
  env: string;
  recipient: HostedCryptoRecipientKind;
  rootKeyId: string;
  userId: string;
}

export function getHostedCryptoDomainForLane(
  lane: HostedCryptoLane,
): HostedCryptoDomain {
  return HOSTED_CRYPTO_LANE_DOMAINS[lane];
}

export function isHostedCryptoDomain(value: string): value is HostedCryptoDomain {
  return (HOSTED_CRYPTO_DOMAINS as readonly string[]).includes(value);
}

export function isHostedCryptoLane(value: string): value is HostedCryptoLane {
  return (HOSTED_CRYPTO_LANES as readonly string[]).includes(value);
}

export function createHostedDomainRootKeyId(domain: HostedCryptoDomain): string {
  return `udrk:${domain}:${crypto.randomUUID()}`;
}

export function generateHostedDomainRootKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(HOSTED_DOMAIN_ROOT_KEY_BYTES));
}

export function buildHostedDomainRootWrapContext(
  input: HostedDomainRootWrapContextInput,
): Record<string, string> {
  const domain = requireHostedCryptoDomain(
    input.domain,
    "Hosted domain root wrap context domain",
  );
  const recipient = requireHostedCryptoRecipientKind(
    input.recipient,
    "Hosted domain root wrap context recipient",
  );
  assertHostedCryptoRecipientAllowedForDomain({
    domain,
    label: "Hosted domain root wrap context recipient",
    recipient,
  });
  return {
    app: "murph",
    domain,
    env: requireNonEmptyString(input.env, "Hosted domain root wrap context env"),
    purpose: "hosted-domain-root-wrap",
    recipient,
    rootKeyId: requireNonEmptyString(
      input.rootKeyId,
      "Hosted domain root wrap context rootKeyId",
    ),
    schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA,
    userId: requireNonEmptyString(
      input.userId,
      "Hosted domain root wrap context userId",
    ),
  };
}

export function serializeAdditionalAuthenticatedData(
  encryptionContext: Record<string, string>,
): string {
  return canonicalJson(encryptionContext);
}

export function buildHostedDomainRootEnvelopeSigningPayload(
  envelope: HostedDomainRootKeyEnvelopeBodyV1,
): Uint8Array {
  return utf8(canonicalJson(envelope));
}

export function attachHostedDomainRootEnvelopeSignature(input: {
  alg: HostedDomainRootKeyAuthoritySignatureV1["alg"];
  body: HostedDomainRootKeyEnvelopeBodyV1;
  keyVersionName: string;
  signature: string;
  signedAt?: string;
}): HostedDomainRootKeyEnvelopeV1 {
  return {
    ...input.body,
    authoritySignature: {
      alg: input.alg,
      keyVersionName: requireNonEmptyString(
        input.keyVersionName,
        "Hosted domain root authority signature keyVersionName",
      ),
      signedAt: input.signedAt ?? new Date().toISOString(),
      signature: requireNonEmptyString(
        input.signature,
        "Hosted domain root authority signature signature",
      ),
    },
  };
}

export function parseHostedDomainRootKeyEnvelope(
  value: unknown,
  label = "Hosted domain root key envelope",
): HostedDomainRootKeyEnvelopeV1 {
  const record = requireRecord(value, label);
  const body: HostedDomainRootKeyEnvelopeBodyV1 = {
    createdAt: requireNonEmptyString(record.createdAt, `${label}.createdAt`),
    domain: requireHostedCryptoDomain(record.domain, `${label}.domain`),
    generation: requirePositiveInteger(record.generation, `${label}.generation`),
    rootKeyId: requireNonEmptyString(record.rootKeyId, `${label}.rootKeyId`),
    schema: requireDomainRootEnvelopeSchema(record.schema, `${label}.schema`),
    updatedAt: requireNonEmptyString(record.updatedAt, `${label}.updatedAt`),
    userId: requireNonEmptyString(record.userId, `${label}.userId`),
    wraps: requireArray(record.wraps, `${label}.wraps`).map((entry, index) =>
      parseHostedDomainRootKeyWrap(entry, `${label}.wraps[${index}]`),
    ),
  };
  assertUniqueHostedRecipients(body.wraps, `${label}.wraps`);
  assertHostedDomainRootEnvelopeWrapPolicy(body, `${label}.wraps`);
  const signatureRecord = requireRecord(
    record.authoritySignature,
    `${label}.authoritySignature`,
  );
  const alg = requireNonEmptyString(
    signatureRecord.alg,
    `${label}.authoritySignature.alg`,
  );
  if (alg !== "GCP-KMS-EC-P256-SHA256" && alg !== "GCP-KMS-ML-DSA-65") {
    throw new ContractValidationError(
      `${label}.authoritySignature.alg must be GCP-KMS-EC-P256-SHA256 or GCP-KMS-ML-DSA-65.`,
    );
  }
  return {
    ...body,
    authoritySignature: {
      alg,
      keyVersionName: requireNonEmptyString(
        signatureRecord.keyVersionName,
        `${label}.authoritySignature.keyVersionName`,
      ),
      signedAt: requireNonEmptyString(
        signatureRecord.signedAt,
        `${label}.authoritySignature.signedAt`,
      ),
      signature: requireNonEmptyString(
        signatureRecord.signature,
        `${label}.authoritySignature.signature`,
      ),
    },
  };
}

export function getHostedDomainRootEnvelopeBody(
  envelope: HostedDomainRootKeyEnvelopeV1,
): HostedDomainRootKeyEnvelopeBodyV1 {
  return {
    createdAt: envelope.createdAt,
    domain: envelope.domain,
    generation: envelope.generation,
    rootKeyId: envelope.rootKeyId,
    schema: envelope.schema,
    updatedAt: envelope.updatedAt,
    userId: envelope.userId,
    wraps: envelope.wraps,
  };
}

export function findHostedDomainRootWrap(input: {
  envelope: HostedDomainRootKeyEnvelopeV1;
  recipient: HostedCryptoRecipientKind;
}): HostedDomainRootKeyWrap | null {
  return input.envelope.wraps.find((wrap) => wrap.recipient === input.recipient) ?? null;
}

export function buildHostedSecureBoxAad(fields: HostedSecureBoxAadFields): Uint8Array {
  const domain = requireHostedCryptoDomain(fields.domain, "Hosted secure-box AAD domain");
  const lane = requireHostedCryptoLane(fields.lane, "Hosted secure-box AAD lane");
  const expectedDomain = getHostedCryptoDomainForLane(lane);
  if (expectedDomain !== domain) {
    throw new TypeError(
      `Hosted secure-box AAD lane ${lane} belongs to ${expectedDomain}, not ${domain}.`,
    );
  }
  return utf8(
    canonicalJson({
      domain,
      field: normalizeOptionalString(fields.field),
      lane,
      objectKey: normalizeOptionalString(fields.objectKey),
      purpose: requireNonEmptyString(fields.purpose, "Hosted secure-box AAD purpose"),
      rowId: normalizeOptionalString(fields.rowId),
      scope: requireNonEmptyString(fields.scope, "Hosted secure-box AAD scope"),
      sequence:
        fields.sequence === null || fields.sequence === undefined
          ? null
          : String(fields.sequence),
      table: normalizeOptionalString(fields.table),
      tenant: fields.tenant ?? "murph-hosted",
      userId: requireNonEmptyString(fields.userId, "Hosted secure-box AAD userId"),
    }),
  );
}

export async function sealHostedSecureBox(input: {
  aad: Uint8Array;
  domain: HostedCryptoDomain;
  lane: HostedCryptoLane;
  plaintext: Uint8Array;
  rootKey: Uint8Array;
  rootKeyId: string;
  scope: string;
}): Promise<HostedSecureBoxEnvelopeV1> {
  const domain = requireHostedCryptoDomain(input.domain, "Hosted secure-box domain");
  const lane = requireHostedCryptoLane(input.lane, "Hosted secure-box lane");
  const expectedDomain = getHostedCryptoDomainForLane(lane);
  if (expectedDomain !== domain) {
    throw new TypeError(`Hosted crypto lane ${lane} belongs to ${expectedDomain}, not ${domain}.`);
  }
  const scope = requireNonEmptyString(input.scope, "Hosted secure-box scope");
  const key = await deriveHostedSecureBoxKey({
    domain,
    lane,
    rootKey: input.rootKey,
    rootKeyId: input.rootKeyId,
    scope,
  });
  const iv = crypto.getRandomValues(new Uint8Array(HOSTED_SECURE_BOX_IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData: toArrayBuffer(input.aad), iv, name: "AES-GCM" },
      key,
      toArrayBuffer(input.plaintext),
    ),
  );
  return {
    alg: "AES-256-GCM-HKDF-SHA256",
    ciphertext: encodeBase64(ciphertext),
    domain,
    iv: encodeBase64(iv),
    lane,
    rootKeyId: requireNonEmptyString(input.rootKeyId, "Hosted secure-box rootKeyId"),
    schema: HOSTED_SECURE_BOX_ENVELOPE_SCHEMA,
    scope,
  };
}

export async function openHostedSecureBox(input: {
  aad: Uint8Array;
  envelope: HostedSecureBoxEnvelopeV1;
  expectedDomain: HostedCryptoDomain;
  expectedLane: HostedCryptoLane;
  expectedRootKeyId?: string | null;
  expectedScope?: string | null;
  rootKey: Uint8Array;
}): Promise<Uint8Array> {
  const envelope = parseHostedSecureBoxEnvelope(input.envelope);
  if (envelope.domain !== input.expectedDomain) {
    throw new Error(`Hosted secure-box domain mismatch: expected ${input.expectedDomain}.`);
  }
  if (envelope.lane !== input.expectedLane) {
    throw new Error(`Hosted secure-box lane mismatch: expected ${input.expectedLane}.`);
  }
  if (input.expectedRootKeyId && envelope.rootKeyId !== input.expectedRootKeyId) {
    throw new Error("Hosted secure-box rootKeyId mismatch.");
  }
  if (input.expectedScope && envelope.scope !== input.expectedScope) {
    throw new Error("Hosted secure-box scope mismatch.");
  }
  const key = await deriveHostedSecureBoxKey({
    domain: envelope.domain,
    lane: envelope.lane,
    rootKey: input.rootKey,
    rootKeyId: envelope.rootKeyId,
    scope: envelope.scope,
  });
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        additionalData: toArrayBuffer(input.aad),
        iv: toArrayBuffer(
          decodeBase64(envelope.iv),
        ),
        name: "AES-GCM",
      },
      key,
      toArrayBuffer(decodeBase64(envelope.ciphertext)),
    ),
  );
}

export function serializeHostedSecureBoxEnvelope(
  envelope: HostedSecureBoxEnvelopeV1,
): string {
  return JSON.stringify(envelope);
}

export function parseSerializedHostedSecureBoxEnvelope(
  value: string,
): HostedSecureBoxEnvelopeV1 {
  return parseHostedSecureBoxEnvelope(JSON.parse(value));
}

export function parseHostedSecureBoxEnvelope(
  value: unknown,
  label = "Hosted secure-box envelope",
): HostedSecureBoxEnvelopeV1 {
  const record = requireRecord(value, label);
  const envelope: HostedSecureBoxEnvelopeV1 = {
    alg: requireLiteral(record.alg, "AES-256-GCM-HKDF-SHA256", `${label}.alg`),
    ciphertext: requireNonEmptyString(record.ciphertext, `${label}.ciphertext`),
    domain: requireHostedCryptoDomain(record.domain, `${label}.domain`),
    iv: requireNonEmptyString(record.iv, `${label}.iv`),
    lane: requireHostedCryptoLane(record.lane, `${label}.lane`),
    rootKeyId: requireNonEmptyString(record.rootKeyId, `${label}.rootKeyId`),
    schema: requireLiteral(record.schema, HOSTED_SECURE_BOX_ENVELOPE_SCHEMA, `${label}.schema`),
    scope: requireNonEmptyString(record.scope, `${label}.scope`),
  };
  decodeFixedBase64(envelope.iv, HOSTED_SECURE_BOX_IV_BYTES, "Hosted secure-box IV");
  const expectedDomain = getHostedCryptoDomainForLane(envelope.lane);
  if (expectedDomain !== envelope.domain) {
    throw new ContractValidationError(`${label}.lane belongs to ${expectedDomain}, not ${envelope.domain}.`);
  }
  return envelope;
}

interface HostedRecipientWrapInput {
  encryptionContext: Record<string, string>;
  recipient: HostedCryptoEcdhRecipientKind;
  recipientKeyId: string;
  recipientPublicJwk: JsonWebKey | HostedRecipientPublicJwk;
  rootKey: Uint8Array;
  teePolicyId?: string | null;
}

export async function wrapHostedDomainRootKeyForRecipient(input: HostedRecipientWrapInput): Promise<HostedRecipientWrappedDomainRootKey> {
  return input.recipientPublicJwk.kty === "AKP"
    ? wrapHostedDomainRootKeyWithMlKem768(input)
    : wrapHostedDomainRootKeyWithP256Ecdh(input);
}

export async function unwrapHostedDomainRootKeyForRecipient(input: {
  privateJwk: JsonWebKey | HostedRecipientPrivateJwk;
  wrap: HostedRecipientWrappedDomainRootKey;
}): Promise<Uint8Array> {
  if (input.wrap.kind === HOSTED_ML_KEM_WRAP_KIND && input.privateJwk.kty === "AKP") {
    return unwrapHostedDomainRootKeyWithMlKem768({ privateJwk: input.privateJwk, wrap: input.wrap });
  }
  if (input.wrap.kind === "p256-ecdh-aesgcm" && input.privateJwk.kty === "EC") {
    return unwrapHostedDomainRootKeyWithP256Ecdh({ privateJwk: input.privateJwk, wrap: input.wrap });
  }
  throw new ContractValidationError("Hosted recipient private key algorithm does not match the domain root wrap.");
}

type MlKemWrapBinding = Pick<HostedMlKem768WrappedDomainRootKey,
  "encryptionContext" | "kemCiphertext" | "recipient" | "recipientKeyId" | "teePolicyId">;

async function deriveMlKemWrapKey(sharedSecret: ArrayBuffer, binding: MlKemWrapBinding) {
  if (sharedSecret.byteLength !== 32) throw new Error("Invalid ML-KEM-768 shared secret length.");
  const info = new TextEncoder().encode(canonicalJson({
    encryptionContext: binding.encryptionContext,
    kemCiphertext: binding.kemCiphertext,
    recipient: binding.recipient,
    recipientKeyId: binding.recipientKeyId,
    schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA,
    teePolicyId: binding.teePolicyId ?? null,
    wrapAlg: "ML-KEM-768-HKDF-SHA256-AES-256-GCM",
  }));
  // RFC 5869 extract and expand for L = HashLen. Node's HKDF API caps info
  // at 1024 bytes, shorter than the canonical transcript containing the KEM ciphertext.
  const hmac = { name: "HMAC", hash: "SHA-256" };
  const saltKey = await crypto.subtle.importKey("raw", HOSTED_ML_KEM_WRAP_SALT, hmac, false, ["sign"]);
  const prk = await crypto.subtle.sign(hmac, saltKey, sharedSecret);
  let okm: ArrayBuffer | undefined;
  try {
    const expandKey = await crypto.subtle.importKey("raw", prk, hmac, false, ["sign"]);
    const block = new Uint8Array(info.length + 1);
    block.set(info);
    block[info.length] = 1;
    okm = await crypto.subtle.sign(hmac, expandKey, block);
    const key = await crypto.subtle.importKey("raw", okm, "AES-GCM", false, ["encrypt", "decrypt"]);
    return { key, additionalData: info };
  } finally {
    new Uint8Array(prk).fill(0);
    if (okm) new Uint8Array(okm).fill(0);
  }
}

export async function wrapHostedDomainRootKeyWithMlKem768(input: HostedRecipientWrapInput): Promise<HostedMlKem768WrappedDomainRootKey> {
  const rootKey = requireRootKey(input.rootKey, "ML-KEM wrap rootKey");
  const jwk = parseHostedRecipientPublicJwk(input.recipientPublicJwk);
  if (jwk.kty !== "AKP") throw new ContractValidationError("ML-KEM wrap requires an ML-KEM-768 public key.");
  const recipient = requireHostedCryptoEcdhRecipientKind(input.recipient, "ML-KEM wrap recipient");
  const teePolicyId = normalizeHostedTeePolicyId(input.teePolicyId ?? null, recipient, "ML-KEM wrap teePolicyId");
  const context = normalizeStringRecord(input.encryptionContext, "ML-KEM wrap encryptionContext");
  const recipientKeyId = requireNonEmptyString(input.recipientKeyId, "ML-KEM wrap recipientKeyId");
  // Node and workerd expose the modern methods on the native global SubtleCrypto.
  const subtle = crypto.subtle as webcrypto.SubtleCrypto;
  const publicKey = await subtle.importKey("jwk", jwk, jwk.alg, false, ["encapsulateBits"]);
  const { ciphertext, sharedKey } = await subtle.encapsulateBits(jwk.alg, publicKey);
  const plaintext = Uint8Array.from(rootKey);
  try {
    if (ciphertext.byteLength !== HOSTED_ML_KEM_CIPHERTEXT_BYTES) throw new Error("Invalid ML-KEM-768 ciphertext length.");
    const binding = {
      encryptionContext: context,
      kemCiphertext: encodeBase64(new Uint8Array(ciphertext)),
      recipient,
      recipientKeyId,
      ...(teePolicyId ? { teePolicyId } : {}),
    };
    const { key, additionalData } = await deriveMlKemWrapKey(sharedKey, binding);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ additionalData, iv, name: "AES-GCM" }, key, plaintext);
    return {
      ...binding,
      ciphertext: encodeBase64(new Uint8Array(sealed)),
      iv: encodeBase64(iv),
      kind: HOSTED_ML_KEM_WRAP_KIND,
    };
  } finally {
    new Uint8Array(sharedKey).fill(0);
    plaintext.fill(0);
  }
}

export async function unwrapHostedDomainRootKeyWithMlKem768(input: {
  privateJwk: JsonWebKey | HostedRecipientPrivateJwk;
  wrap: HostedMlKem768WrappedDomainRootKey;
}): Promise<Uint8Array> {
  const wrap = parseHostedMlKem768WrappedDomainRootKey(input.wrap, "ML-KEM domain root wrap");
  const jwk = parseHostedRecipientPrivateJwk(input.privateJwk);
  if (jwk.kty !== "AKP") throw new ContractValidationError("ML-KEM unwrap requires an ML-KEM-768 private key.");
  const subtle = crypto.subtle as webcrypto.SubtleCrypto;
  const privateKey = await subtle.importKey("jwk", jwk, jwk.alg, false, ["decapsulateBits"]);
  const sharedKey = await subtle.decapsulateBits(jwk.alg, privateKey, toArrayBuffer(decodeBase64(wrap.kemCiphertext)));
  try {
    const { key, additionalData } = await deriveMlKemWrapKey(sharedKey, wrap);
    return new Uint8Array(await crypto.subtle.decrypt(
      { additionalData, iv: toArrayBuffer(decodeBase64(wrap.iv)), name: "AES-GCM" },
      key, toArrayBuffer(decodeBase64(wrap.ciphertext)),
    ));
  } finally {
    new Uint8Array(sharedKey).fill(0);
  }
}

export async function wrapHostedDomainRootKeyWithP256Ecdh(input: HostedRecipientWrapInput): Promise<HostedEcdhWrappedDomainRootKey> {
  const recipient = requireHostedCryptoEcdhRecipientKind(input.recipient, "ECDH wrap recipient");
  const recipientKeyId = requireNonEmptyString(input.recipientKeyId, "ECDH wrap recipientKeyId");
  const rootKey = requireRootKey(input.rootKey, "ECDH wrap rootKey");
  const teePolicyId = normalizeHostedTeePolicyId(
    input.teePolicyId ?? null,
    recipient,
    "ECDH wrap teePolicyId",
  );
  const ephemeral = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const recipientPublicJwk = normalizeP256PublicJwk(
    input.recipientPublicJwk,
    "ECDH wrap recipientPublicJwk",
  );
  const recipientPublicKey = await crypto.subtle.importKey(
    "jwk",
    recipientPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: recipientPublicKey },
      ephemeral.privateKey,
      256,
    ),
  );
  let wrapKey: CryptoKey;
  const ephemeralPublicJwk = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
  const wrapAad = buildHostedEcdhWrapAad({
    encryptionContext: input.encryptionContext,
    ephemeralPublicJwk,
    recipient,
    recipientKeyId,
    teePolicyId,
  });
  try {
    wrapKey = await deriveHostedEcdhWrapKey({
      encryptionContext: input.encryptionContext,
      recipient,
      recipientKeyId,
      sharedSecret,
      teePolicyId,
    });
  } finally {
    sharedSecret.fill(0);
  }
  const iv = crypto.getRandomValues(new Uint8Array(HOSTED_ECDH_WRAP_IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData: toArrayBuffer(wrapAad), iv, name: "AES-GCM" },
      wrapKey,
      toArrayBuffer(rootKey),
    ),
  );
  return {
    ciphertext: encodeBase64(ciphertext),
    encryptionContext: normalizeStringRecord(input.encryptionContext, "ECDH wrap encryptionContext"),
    ephemeralPublicJwk: normalizePublicJwkForEnvelope(ephemeralPublicJwk),
    iv: encodeBase64(iv),
    kind: "p256-ecdh-aesgcm",
    recipient,
    recipientKeyId,
    ...(teePolicyId ? { teePolicyId } : {}),
  };
}

export async function unwrapHostedDomainRootKeyWithP256Ecdh(input: {
  privateJwk: JsonWebKey;
  wrap: HostedEcdhWrappedDomainRootKey;
}): Promise<Uint8Array> {
  const wrap = parseHostedEcdhWrappedDomainRootKey(input.wrap, "ECDH domain root wrap");
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    normalizeP256PrivateJwk(input.privateJwk, "ECDH unwrap privateJwk"),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const ephemeralPublicKey = await crypto.subtle.importKey(
    "jwk",
    wrap.ephemeralPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: ephemeralPublicKey },
      privateKey,
      256,
    ),
  );
  const teePolicyId = normalizeHostedTeePolicyId(
    wrap.teePolicyId ?? null,
    wrap.recipient,
    "ECDH unwrap teePolicyId",
  );
  const wrapAad = buildHostedEcdhWrapAad({
    encryptionContext: wrap.encryptionContext,
    ephemeralPublicJwk: wrap.ephemeralPublicJwk,
    recipient: wrap.recipient,
    recipientKeyId: wrap.recipientKeyId,
    teePolicyId,
  });
  let wrapKey: CryptoKey;
  try {
    wrapKey = await deriveHostedEcdhWrapKey({
      encryptionContext: wrap.encryptionContext,
      recipient: wrap.recipient,
      recipientKeyId: wrap.recipientKeyId,
      sharedSecret,
      teePolicyId,
    });
  } finally {
    sharedSecret.fill(0);
  }
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        additionalData: toArrayBuffer(wrapAad),
        iv: toArrayBuffer(
          decodeFixedBase64(wrap.iv, HOSTED_ECDH_WRAP_IV_BYTES, "ECDH root wrap IV"),
        ),
        name: "AES-GCM",
      },
      wrapKey,
      toArrayBuffer(decodeBase64(wrap.ciphertext)),
    ),
  );
}

export async function verifyHostedDomainRootEnvelopeSignatureWithPublicKey(input: {
  envelope: HostedDomainRootKeyEnvelopeV1;
  publicKeyPem: string;
}): Promise<boolean> {
  const publicKey = await importHostedAuthorityVerifyPublicKeyFromPem(input.publicKeyPem);
  const mlDsa = publicKey.algorithm.name === "ML-DSA-65";
  if (input.envelope.authoritySignature.alg !== (mlDsa ? "GCP-KMS-ML-DSA-65" : "GCP-KMS-EC-P256-SHA256")) {
    return false;
  }
  const signature = tryNormalizeHostedDomainRootEnvelopeAuthoritySignature(
    input.envelope.authoritySignature.signature,
    mlDsa,
  );
  if (!signature) {
    return false;
  }
  return crypto.subtle.verify(
    mlDsa ? "ML-DSA-65" : { hash: "SHA-256", name: "ECDSA" },
    publicKey,
    toArrayBuffer(signature),
    toArrayBuffer(
      buildHostedDomainRootEnvelopeSigningPayload(getHostedDomainRootEnvelopeBody(input.envelope)),
    ),
  );
}

export async function assertHostedAuthorityVerifyPublicKeyPem(
  publicKeyPem: string,
): Promise<void> {
  await importHostedAuthorityVerifyPublicKeyFromPem(publicKeyPem);
}

async function deriveHostedSecureBoxKey(input: {
  domain: HostedCryptoDomain;
  lane: HostedCryptoLane;
  rootKey: Uint8Array;
  rootKeyId: string;
  scope: string;
}): Promise<CryptoKey> {
  const root = requireRootKey(input.rootKey, "Hosted secure-box rootKey");
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(root),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      info: toArrayBuffer(utf8(
        canonicalJson({
          alg: "AES-256-GCM-HKDF-SHA256",
          domain: input.domain,
          lane: input.lane,
          rootKeyId: input.rootKeyId,
          scope: input.scope,
          schema: HOSTED_SECURE_BOX_ENVELOPE_SCHEMA,
        }),
      )),
      name: "HKDF",
      salt: HOSTED_SECURE_BOX_HKDF_SALT,
    },
    keyMaterial,
    { length: 256, name: "AES-GCM" },
    false,
    ["decrypt", "encrypt"],
  );
}

async function deriveHostedEcdhWrapKey(input: {
  encryptionContext: Record<string, string>;
  recipient: HostedCryptoEcdhRecipientKind;
  recipientKeyId: string;
  sharedSecret: Uint8Array;
  teePolicyId: string | null;
}): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(input.sharedSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      info: toArrayBuffer(utf8(
        canonicalJson({
          encryptionContext: normalizeStringRecord(
            input.encryptionContext,
            "ECDH wrap encryptionContext",
          ),
          recipient: input.recipient,
          recipientKeyId: input.recipientKeyId,
          schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA,
          teePolicyId: input.teePolicyId,
          wrapAlg: "P-256-ECDH-HKDF-SHA256-AES-GCM",
        }),
      )),
      name: "HKDF",
      salt: HOSTED_ECDH_WRAP_HKDF_SALT,
    },
    keyMaterial,
    { length: 256, name: "AES-GCM" },
    false,
    ["decrypt", "encrypt"],
  );
}

function buildHostedEcdhWrapAad(input: {
  encryptionContext: Record<string, string>;
  ephemeralPublicJwk: JsonWebKey;
  recipient: HostedCryptoEcdhRecipientKind;
  recipientKeyId: string;
  teePolicyId: string | null;
}): Uint8Array {
  return utf8(
    canonicalJson({
      encryptionContext: normalizeStringRecord(
        input.encryptionContext,
        "ECDH wrap encryptionContext",
      ),
      ephemeralPublicJwk: normalizePublicJwkForEnvelope(input.ephemeralPublicJwk),
      recipient: input.recipient,
      recipientKeyId: input.recipientKeyId,
      teePolicyId: input.teePolicyId,
      wrapAlg: "P-256-ECDH-HKDF-SHA256-AES-GCM",
    }),
  );
}

function parseHostedDomainRootKeyWrap(
  value: unknown,
  label: string,
): HostedDomainRootKeyWrap {
  const record = requireRecord(value, label);
  const kind = requireNonEmptyString(record.kind, `${label}.kind`);
  if (kind === "gcp-kms") {
    return parseHostedGcpKmsWrappedDomainRootKey(record, label);
  }
  return parseHostedRecipientWrappedDomainRootKey(record, label);
}

export function parseHostedRecipientWrappedDomainRootKey(value: unknown, label: string): HostedRecipientWrappedDomainRootKey {
  const record = requireRecord(value, label);
  if (record.kind === HOSTED_ML_KEM_WRAP_KIND) return parseHostedMlKem768WrappedDomainRootKey(record, label);
  if (record.kind === "p256-ecdh-aesgcm") return parseHostedEcdhWrappedDomainRootKey(record, label);
  throw new ContractValidationError(`${label}.kind is not a supported recipient wrap algorithm.`);
}

function parseHostedGcpKmsWrappedDomainRootKey(
  value: Record<string, unknown>,
  label: string,
): HostedGcpKmsWrappedDomainRootKey {
  return {
    additionalAuthenticatedData: requireNonEmptyString(
      value.additionalAuthenticatedData,
      `${label}.additionalAuthenticatedData`,
    ),
    ciphertextBlob: requireNonEmptyString(value.ciphertextBlob, `${label}.ciphertextBlob`),
    encryptionContext: requireStringRecord(value.encryptionContext, `${label}.encryptionContext`),
    kind: requireLiteral(value.kind, "gcp-kms", `${label}.kind`),
    kmsKeyName: requireNonEmptyString(value.kmsKeyName, `${label}.kmsKeyName`),
    recipient: requireHostedCryptoKmsRecipientKind(value.recipient, `${label}.recipient`),
  };
}

export function parseHostedEcdhWrappedDomainRootKey(
  value: unknown,
  label: string,
): HostedEcdhWrappedDomainRootKey {
  const record = requireRecord(value, label);
  return {
    ...parseRecipientWrapFields(record, label),
    ephemeralPublicJwk: normalizeP256PublicJwk(
      requireRecord(record.ephemeralPublicJwk, `${label}.ephemeralPublicJwk`), `${label}.ephemeralPublicJwk`,
    ),
    kind: requireLiteral(record.kind, "p256-ecdh-aesgcm", `${label}.kind`),
  };
}

function parseHostedMlKem768WrappedDomainRootKey(value: unknown, label: string): HostedMlKem768WrappedDomainRootKey {
  const record = requireRecord(value, label);
  const fields = parseRecipientWrapFields(record, label);
  const kemCiphertext = requireNonEmptyString(record.kemCiphertext, `${label}.kemCiphertext`);
  assertCanonicalBase64(kemCiphertext, HOSTED_ML_KEM_CIPHERTEXT_BYTES, `${label}.kemCiphertext`);
  assertCanonicalBase64(fields.iv, 12, `${label}.iv`);
  assertCanonicalBase64(fields.ciphertext, HOSTED_DOMAIN_ROOT_KEY_BYTES + 16, `${label}.ciphertext`);
  return { ...fields, kemCiphertext, kind: requireLiteral(record.kind, HOSTED_ML_KEM_WRAP_KIND, `${label}.kind`) };
}

function assertCanonicalBase64(value: string, bytes: number, label: string): void {
  if (value.length !== 4 * Math.ceil(bytes / 3) || encodeBase64(decodeFixedBase64(value, bytes, label)) !== value) {
    throw new ContractValidationError(`${label} must contain ${bytes} canonical base64 bytes.`);
  }
}

function parseRecipientWrapFields(record: Record<string, unknown>, label: string) {
  const recipient = requireHostedCryptoEcdhRecipientKind(record.recipient, `${label}.recipient`);
  if ("teePolicyId" in record && typeof record.teePolicyId !== "string") {
    throw new ContractValidationError(`${label}.teePolicyId must be a string when present.`);
  }
  const teePolicyId = normalizeHostedTeePolicyId(
    "teePolicyId" in record ? (record.teePolicyId as string) : null,
    recipient,
    `${label}.teePolicyId`,
  );
  return {
    ciphertext: requireNonEmptyString(record.ciphertext, `${label}.ciphertext`),
    encryptionContext: requireStringRecord(record.encryptionContext, `${label}.encryptionContext`),
    iv: requireNonEmptyString(record.iv, `${label}.iv`),
    recipient,
    recipientKeyId: requireNonEmptyString(record.recipientKeyId, `${label}.recipientKeyId`),
    ...(teePolicyId ? { teePolicyId } : {}),
  };
}

function assertUniqueHostedRecipients(
  wraps: readonly HostedDomainRootKeyWrap[],
  label: string,
): void {
  const seen = new Set<string>();
  for (const wrap of wraps) {
    const key = wrap.recipient;
    if (seen.has(key)) {
      throw new ContractValidationError(`${label} contains duplicate recipient ${key}.`);
    }
    seen.add(key);
  }
}

function assertHostedDomainRootEnvelopeWrapPolicy(
  body: HostedDomainRootKeyEnvelopeBodyV1,
  label: string,
): void {
  if (body.wraps.length === 0) {
    throw new ContractValidationError(`${label} must contain at least one recipient wrap.`);
  }
  for (const wrap of body.wraps) {
    assertHostedCryptoRecipientAllowedForDomain({
      domain: body.domain,
      label: `${label}.${wrap.recipient}`,
      recipient: wrap.recipient,
    });
    assertHostedDomainRootWrapContextMatchesEnvelope({ body, label, wrap });
  }
}

function assertHostedCryptoRecipientAllowedForDomain(input: {
  domain: HostedCryptoDomain;
  label: string;
  recipient: HostedCryptoRecipientKind;
}): void {
  if (!isHostedCryptoRecipientAllowedForDomain(input)) {
    throw new ContractValidationError(
      `${input.label} ${input.recipient} is not allowed for hosted ${input.domain} domain roots.`,
    );
  }
}

function assertHostedDomainRootWrapContextMatchesEnvelope(input: {
  body: HostedDomainRootKeyEnvelopeBodyV1;
  label: string;
  wrap: HostedDomainRootKeyWrap;
}): void {
  const context = input.wrap.encryptionContext;
  const expected = {
    app: "murph",
    domain: input.body.domain,
    purpose: "hosted-domain-root-wrap",
    recipient: input.wrap.recipient,
    rootKeyId: input.body.rootKeyId,
    schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA,
    userId: input.body.userId,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (context[key] !== value) {
      throw new ContractValidationError(
        `${input.label}.${input.wrap.recipient}.encryptionContext.${key} mismatch.`,
      );
    }
  }
  requireNonEmptyString(
    context.env,
    `${input.label}.${input.wrap.recipient}.encryptionContext.env`,
  );
  if (
    input.wrap.kind === "gcp-kms"
    && input.wrap.additionalAuthenticatedData !== serializeAdditionalAuthenticatedData(context)
  ) {
    throw new ContractValidationError(`${input.label}.${input.wrap.recipient}.additionalAuthenticatedData mismatch.`);
  }
}

function requireDomainRootEnvelopeSchema(value: unknown, label: string) {
  return requireLiteral(value, HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA, label);
}

function requireHostedCryptoDomain(value: unknown, label: string): HostedCryptoDomain {
  const text = requireNonEmptyString(value, label);
  if (!isHostedCryptoDomain(text)) {
    throw new ContractValidationError(`${label} must be a hosted crypto domain.`);
  }
  return text;
}

function requireHostedCryptoLane(value: unknown, label: string): HostedCryptoLane {
  const text = requireNonEmptyString(value, label);
  if (!isHostedCryptoLane(text)) {
    throw new ContractValidationError(`${label} must be a hosted crypto lane.`);
  }
  return text;
}

function requireHostedCryptoRecipientKind(value: unknown, label: string): HostedCryptoRecipientKind {
  const text = requireNonEmptyString(value, label);
  if (
    ![...HOSTED_CRYPTO_KMS_RECIPIENT_KINDS, ...HOSTED_CRYPTO_ECDH_RECIPIENT_KINDS].includes(
      text as HostedCryptoRecipientKind,
    )
  ) {
    throw new ContractValidationError(`${label} must be a hosted crypto recipient.`);
  }
  return text as HostedCryptoRecipientKind;
}

function requireHostedCryptoKmsRecipientKind(
  value: unknown,
  label: string,
): HostedCryptoKmsRecipientKind {
  const text = requireNonEmptyString(value, label);
  if (!(HOSTED_CRYPTO_KMS_RECIPIENT_KINDS as readonly string[]).includes(text)) {
    throw new ContractValidationError(`${label} must be a hosted KMS recipient.`);
  }
  return text as HostedCryptoKmsRecipientKind;
}

function requireHostedCryptoEcdhRecipientKind(
  value: unknown,
  label: string,
): HostedCryptoEcdhRecipientKind {
  const text = requireNonEmptyString(value, label);
  if (!(HOSTED_CRYPTO_ECDH_RECIPIENT_KINDS as readonly string[]).includes(text)) {
    throw new ContractValidationError(`${label} must be a hosted ECDH recipient.`);
  }
  return text as HostedCryptoEcdhRecipientKind;
}

function requireRootKey(value: Uint8Array, label: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength !== HOSTED_DOMAIN_ROOT_KEY_BYTES) {
    throw new TypeError(`${label} must be ${HOSTED_DOMAIN_ROOT_KEY_BYTES} bytes.`);
  }
  return value;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an array.`);
  }
  return value;
}

function requireStringRecord(value: unknown, label: string): Record<string, string> {
  return normalizeStringRecord(requireRecord(value, label), label);
}

function normalizeStringRecord(value: Record<string, unknown>, label: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new ContractValidationError(`${label}.${key} must be a non-empty string.`);
    }
    out[key] = entry;
  }
  return out;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ContractValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requirePositiveInteger(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new ContractValidationError(`${label} must be a positive integer.`);
  }
  return value as number;
}

function requireLiteral<T extends string>(value: unknown, expected: T, label: string): T {
  if (value !== expected) {
    throw new ContractValidationError(`${label} must be ${expected}.`);
  }
  return expected;
}

function normalizePublicJwkForEnvelope(jwk: JsonWebKey): JsonWebKey {
  return normalizeP256PublicJwk(jwk, "P-256 public JWK");
}

function normalizeP256PublicJwk(jwk: JsonWebKey, label: string): JsonWebKey {
  if (
    jwk.kty !== "EC"
    || jwk.crv !== "P-256"
    || typeof jwk.x !== "string"
    || typeof jwk.y !== "string"
    || jwk.x.length === 0
    || jwk.y.length === 0
    || jwk.d !== undefined
    || ("priv" in jwk && jwk.priv !== undefined)
  ) {
    throw new ContractValidationError(`${label} must be a public P-256 EC JWK.`);
  }
  return {
    crv: "P-256",
    ext: true,
    key_ops: [],
    kty: "EC",
    x: jwk.x,
    y: jwk.y,
  };
}

function normalizeP256PrivateJwk(jwk: JsonWebKey, label: string): JsonWebKey {
  if (
    jwk.kty !== "EC"
    || jwk.crv !== "P-256"
    || typeof jwk.d !== "string"
    || typeof jwk.x !== "string"
    || typeof jwk.y !== "string"
    || jwk.d.length === 0
    || jwk.x.length === 0
    || jwk.y.length === 0
  ) {
    throw new TypeError(`${label} must be a private P-256 EC JWK with d, x, and y.`);
  }
  return {
    crv: "P-256",
    d: jwk.d,
    ext: false,
    key_ops: ["deriveBits"],
    kty: "EC",
    x: jwk.x,
    y: jwk.y,
  };
}

function normalizeHostedTeePolicyId(
  value: string | null,
  recipient: HostedCryptoEcdhRecipientKind,
  label: string,
): string | null {
  const normalized = typeof value === "string" && value.length > 0 ? value : null;
  if (recipient === "tee-runtime-attested") {
    return requireNonEmptyString(normalized, label);
  }
  if (normalized !== null) {
    throw new ContractValidationError(`${label} is only valid for tee-runtime-attested recipients.`);
  }
  return null;
}

function decodeAuthoritySpki(pem: string): Uint8Array {
  const match = /^-----BEGIN PUBLIC KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PUBLIC KEY-----$/u.exec(pem.trim());
  if (!match) throw new ContractValidationError("Hosted authority key must be a public SPKI PEM.");
  return decodeBase64(match[1]!.replace(/\s+/gu, ""));
}

// DER AlgorithmIdentifiers including parameters: id-ecPublicKey + prime256v1,
// or id-ml-dsa-65 (2.16.840.1.101.3.4.3.18) with absent parameters.
const EC_P256_ALGORITHM_ID = [
  0x30, 0x13,
  0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
];
const ML_DSA_65_ALGORITHM_ID = [
  0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12,
];

function authoritySpkiAlgorithm(spki: Uint8Array): "ES256" | "ML-DSA-65" {
  const { length, nextOffset } = readDerLength(spki, 1);
  if (spki[0] === 0x30 && nextOffset + length === spki.length) {
    const matches = (id: number[]) => id.every((byte, i) => spki[nextOffset + i] === byte);
    if (matches(ML_DSA_65_ALGORITHM_ID)) return "ML-DSA-65";
    if (matches(EC_P256_ALGORITHM_ID)) return "ES256";
  }
  throw new ContractValidationError("Unsupported hosted authority SPKI algorithm.");
}

export function detectHostedAuthorityVerifyPublicKeyAlgorithm(publicKeyPem: string): "ES256" | "ML-DSA-65" {
  return authoritySpkiAlgorithm(decodeAuthoritySpki(publicKeyPem));
}

export async function importHostedAuthorityVerifyPublicKeyFromPem(publicKeyPem: string): Promise<CryptoKey> {
  const spki = decodeAuthoritySpki(publicKeyPem);
  return crypto.subtle.importKey(
    "spki",
    toArrayBuffer(spki),
    authoritySpkiAlgorithm(spki) === "ML-DSA-65" ? "ML-DSA-65" : { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

function normalizeP256EcdsaSignature(signature: Uint8Array): Uint8Array {
  if (signature.byteLength === 64) {
    return signature;
  }
  if (signature[0] !== 0x30) {
    throw new ContractValidationError("ECDSA signature must be DER sequence or P-1363 raw signature.");
  }
  let offset = 1;
  const sequenceLength = readDerLength(signature, offset);
  offset = sequenceLength.nextOffset;
  if (sequenceLength.length + offset !== signature.byteLength) {
    throw new ContractValidationError("ECDSA DER signature has invalid length.");
  }
  const r = readDerInteger(signature, offset);
  offset = r.nextOffset;
  const s = readDerInteger(signature, offset);
  if (s.nextOffset !== signature.byteLength) {
    throw new ContractValidationError("ECDSA DER signature contains trailing bytes.");
  }
  return concatBytes(leftPadTo32(r.value), leftPadTo32(s.value));
}

function tryNormalizeHostedDomainRootEnvelopeAuthoritySignature(
  signature: string,
  mlDsa: boolean,
): Uint8Array | null {
  try {
    const bytes = decodeBase64(signature);
    if (mlDsa) return bytes.length === 3309 ? bytes : null;
    return normalizeP256EcdsaSignature(bytes);
  } catch {
    return null;
  }
}

function readDerLength(bytes: Uint8Array, offset: number): { length: number; nextOffset: number } {
  const first = bytes[offset];
  if (first === undefined) {
    throw new ContractValidationError("Missing DER length.");
  }
  if ((first & 0x80) === 0) {
    return { length: first, nextOffset: offset + 1 };
  }
  const count = first & 0x7f;
  if (count <= 0 || count > 2) {
    throw new ContractValidationError("Unsupported DER length encoding.");
  }
  let length = 0;
  for (let index = 0; index < count; index += 1) {
    const byte = bytes[offset + 1 + index];
    if (byte === undefined) {
      throw new ContractValidationError("Truncated DER length.");
    }
    length = (length << 8) | byte;
  }
  return { length, nextOffset: offset + 1 + count };
}

function readDerInteger(bytes: Uint8Array, offset: number): { value: Uint8Array; nextOffset: number } {
  if (bytes[offset] !== 0x02) {
    throw new ContractValidationError("Expected DER integer.");
  }
  const length = readDerLength(bytes, offset + 1);
  const start = length.nextOffset;
  const end = start + length.length;
  if (end > bytes.byteLength) {
    throw new ContractValidationError("Truncated DER integer.");
  }
  let value = bytes.slice(start, end);
  while (value.byteLength > 0 && value[0] === 0x00) {
    value = value.slice(1);
  }
  return { nextOffset: end, value };
}

function leftPadTo32(value: Uint8Array): Uint8Array {
  if (value.byteLength > 32) {
    throw new ContractValidationError("ECDSA integer is larger than P-256 size.");
  }
  const out = new Uint8Array(32);
  out.set(value, 32 - value.byteLength);
  return out;
}

export { canonicalJson as canonicalHostedCryptoJson };

function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new ContractValidationError("Cannot canonicalize non-finite number.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  throw new ContractValidationError("Cannot canonicalize unsupported JSON value.");
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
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
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

function decodeFixedBase64(value: string, expectedBytes: number, label: string): Uint8Array {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
    throw new ContractValidationError(`${label} must be base64.`);
  }
  const decoded = decodeBase64(value);
  if (decoded.byteLength !== expectedBytes) {
    throw new ContractValidationError(`${label} must decode to ${expectedBytes} bytes.`);
  }
  return decoded;
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const out = new Uint8Array(first.byteLength + second.byteLength);
  out.set(first, 0);
  out.set(second, first.byteLength);
  return out;
}

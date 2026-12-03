import "server-only";

import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { createHash, createPublicKey, type webcrypto } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { COSEALG, cose, decodeCredentialPublicKey, isoCBOR } from "@simplewebauthn/server/helpers";

export const MAX_APPROVAL_PASSKEYS = 8;
export const APPROVED_APPROVAL_PASSKEY_ALGORITHMS = [
  COSEALG.ML_DSA_65, COSEALG.ML_DSA_44, COSEALG.ML_DSA_87, COSEALG.EdDSA, COSEALG.ES256,
] as const;
const RETIRED_RSA_ALGORITHMS = [
  COSEALG.RS256, COSEALG.RS384, COSEALG.RS512, COSEALG.PS256, COSEALG.PS384, COSEALG.PS512, COSEALG.RS1,
];
const ML_DSA_PUBLIC_KEY_BYTES = new Map([
  [COSEALG.ML_DSA_44, 1312], [COSEALG.ML_DSA_65, 1952], [COSEALG.ML_DSA_87, 2592],
]);

export interface ApprovalPasskey {
  id: string;
  publicKey: string;
  counter: number;
}

function approvalPublicKey(credential: ApprovalPasskey): cose.COSEPublicKey | null {
  try {
    const bytes = Buffer.from(credential.publicKey, "base64url");
    if (bytes.toString("base64url") !== credential.publicKey) return null;
    const key = decodeCredentialPublicKey(bytes);
    // Registration stores a re-encoded CBOR map. The decoder alone ignores trailing bytes.
    if (!(key instanceof Map) || !bytes.equals(isoCBOR.encode(key))) return null;
    return key;
  } catch {
    return null;
  }
}

function isImportablePublicKey(key: webcrypto.JsonWebKey): boolean {
  try {
    createPublicKey({ format: "jwk", key });
    return true;
  } catch {
    return false;
  }
}

function hasByteLength(value: unknown, length: number | undefined): value is Uint8Array {
  return value instanceof Uint8Array && value.length === length;
}

function hasApprovedPublicKey(key: cose.COSEPublicKey): boolean {
  const algorithm = key.get(cose.COSEKEYS.alg);
  if (algorithm === undefined || !APPROVED_APPROVAL_PASSKEY_ALGORITHMS.some((approved) => approved === algorithm)) return false;
  if (algorithm === COSEALG.ES256 && cose.isCOSEPublicKeyEC2(key)) {
    const x = key.get(cose.COSEKEYS.x);
    const y = key.get(cose.COSEKEYS.y);
    return key.get(cose.COSEKEYS.crv) === cose.COSECRV.P256
      && hasByteLength(x, 32) && hasByteLength(y, 32)
      && isImportablePublicKey({
        kty: "EC", crv: "P-256", x: Buffer.from(x).toString("base64url"), y: Buffer.from(y).toString("base64url"),
      });
  }
  if (algorithm === COSEALG.EdDSA && cose.isCOSEPublicKeyOKP(key)) {
    const x = key.get(cose.COSEKEYS.x);
    return key.get(cose.COSEKEYS.crv) === cose.COSECRV.ED25519
      && hasByteLength(x, 32)
      && isImportablePublicKey({ kty: "OKP", crv: "Ed25519", x: Buffer.from(x).toString("base64url") });
  }
  return cose.isCOSEPublicKeyAKP(key) && hasByteLength(key.get(cose.COSEKEYS.pub), ML_DSA_PUBLIC_KEY_BYTES.get(algorithm));
}

function hasRetiredRsaPublicKey(key: cose.COSEPublicKey): boolean {
  if (!cose.isCOSEPublicKeyRSA(key)) return false;
  const algorithm = key.get(cose.COSEKEYS.alg);
  const modulus = key.get(cose.COSEKEYS.n);
  const exponent = key.get(cose.COSEKEYS.e);
  if (algorithm === undefined || !RETIRED_RSA_ALGORITHMS.includes(algorithm)) return false;
  if (!(modulus instanceof Uint8Array) || modulus.length < 256 || modulus[0] < 0x80 || modulus[modulus.length - 1] % 2 !== 1) return false;
  if (!(exponent instanceof Uint8Array) || exponent.length === 0 || exponent[0] === 0) return false;
  const e = BigInt("0x" + Buffer.from(exponent).toString("hex"));
  return e >= 3n && e % 2n === 1n
    && isImportablePublicKey({
      kty: "RSA", n: Buffer.from(modulus).toString("base64url"), e: Buffer.from(exponent).toString("base64url"),
    });
}

export function isApprovedApprovalPasskey(credential: ApprovalPasskey): boolean {
  const key = approvalPublicKey(credential);
  return key !== null && hasApprovedPublicKey(key);
}

export function isRetiredRsaApprovalPasskey(credential: ApprovalPasskey): boolean {
  const key = approvalPublicKey(credential);
  return key !== null && hasRetiredRsaPublicKey(key);
}

// The signed challenge message already binds the action, member/session,
// application origin and expiry. Use all of it as the WebAuthn challenge.
export function approvalWebAuthnChallenge(message: string): string {
  return createHash("sha256")
    .update("murph.approval.webauthn.v1\n")
    .update(message)
    .digest("base64url");
}

export function approvalPasskeyRegistrationOptions(input: {
  credentials: readonly ApprovalPasskey[];
  memberId: string;
  message: string;
  origin: string;
}) {
  if (input.credentials.length >= MAX_APPROVAL_PASSKEYS) {
    throw hostedOnboardingError({ code: "SENSITIVE_ACTION_PASSKEY_LIMIT", httpStatus: 409, message: "This account already has eight approval passkeys." });
  }
  return generateRegistrationOptions({
    rpID: new URL(input.origin).hostname,
    rpName: "Murph",
    userID: createHash("sha256").update(input.memberId).digest(),
    userName: "Murph",
    userDisplayName: "Murph",
    challenge: Buffer.from(approvalWebAuthnChallenge(input.message), "base64url"),
    attestationType: "none",
    supportedAlgorithmIDs: [...APPROVED_APPROVAL_PASSKEY_ALGORITHMS],
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
    excludeCredentials: input.credentials.map(({ id }) => ({ id })),
  });
}

export async function verifyApprovalPasskeyRegistration(input: {
  message: string;
  origin: string;
  response: RegistrationResponseJSON;
}): Promise<ApprovalPasskey> {
  const result = await verifyRegistrationResponse({
    supportedAlgorithmIDs: [...APPROVED_APPROVAL_PASSKEY_ALGORITHMS],
    response: input.response,
    expectedChallenge: approvalWebAuthnChallenge(input.message),
    expectedOrigin: input.origin,
    expectedRPID: new URL(input.origin).hostname,
    requireUserVerification: true,
  });
  if (!result.verified || !result.registrationInfo) {
    throw new Error("Passkey registration could not be verified.");
  }
  const credential = result.registrationInfo.credential;
  const passkey = {
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    counter: credential.counter,
  };
  if (!isApprovedApprovalPasskey(passkey)) throw new Error("Passkey registration has an invalid public key.");
  return passkey;
}

export function approvalPasskeyAuthenticationOptions(input: {
  credentials: readonly ApprovalPasskey[];
  message: string;
  origin: string;
}) {
  const approved = input.credentials.filter(isApprovedApprovalPasskey);
  if (approved.length === 0) {
    throw new Error("Set up an approved passkey before approving this action.");
  }
  return generateAuthenticationOptions({
    rpID: new URL(input.origin).hostname,
    challenge: Buffer.from(approvalWebAuthnChallenge(input.message), "base64url"),
    userVerification: "required",
    allowCredentials: approved.map(({ id }) => ({ id })),
  });
}

export async function verifyApprovalPasskeyAssertion(input: {
  credentials: readonly ApprovalPasskey[];
  message: string;
  origin: string;
  response: AuthenticationResponseJSON;
}): Promise<ApprovalPasskey[]> {
  const credential = input.credentials.find(({ id }) => id === input.response.id);
  if (!credential || !isApprovedApprovalPasskey(credential)) {
    throw new Error("This passkey is no longer available for this account.");
  }
  const result = await verifyAuthenticationResponse({
    response: input.response,
    expectedChallenge: approvalWebAuthnChallenge(input.message),
    expectedOrigin: input.origin,
    expectedRPID: new URL(input.origin).hostname,
    requireUserVerification: true,
    credential: {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey, "base64url"),
      counter: credential.counter,
    },
  });
  if (!result.verified || !result.authenticationInfo.userVerified) {
    throw new Error("Your passkey approval could not be verified.");
  }
  return input.credentials.map((entry) => entry.id === credential.id
    ? { ...entry, counter: result.authenticationInfo.newCounter }
    : entry);
}

export function parseApprovalPasskeys(value: string): ApprovalPasskey[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // JSON.parse can include part of the decrypted value in its error message.
    throw new TypeError("Approval credentials are invalid.");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_APPROVAL_PASSKEYS) {
    throw new TypeError("Approval credentials are invalid.");
  }
  const ids = new Set<string>();
  return parsed.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") {
      throw new TypeError("Approval credential is invalid.");
    }
    const id: unknown = Reflect.get(entry, "id");
    const publicKey: unknown = Reflect.get(entry, "publicKey");
    const counter: unknown = Reflect.get(entry, "counter");
    if (
      !isBase64Url(id, 2048)
      || !isBase64Url(publicKey, 8192)
      || typeof counter !== "number"
      || !Number.isSafeInteger(counter)
      || counter < 0
      || counter > 0xffff_ffff
      || ids.has(id)
    ) {
      throw new TypeError("Approval credential is invalid.");
    }
    const credential = { id, publicKey, counter };
    const key = approvalPublicKey(credential);
    if (!key || !(hasApprovedPublicKey(key) || hasRetiredRsaPublicKey(key))) {
      throw new TypeError("Approval credential public key is invalid.");
    }
    ids.add(id);
    return credential;
  });
}

function isBase64Url(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && /^[A-Za-z0-9_-]+$/u.test(value)
    && Buffer.from(value, "base64url").toString("base64url") === value;
}

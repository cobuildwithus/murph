import { describe, expect, it, vi } from "vitest";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { COSEALG, isoCBOR } from "@simplewebauthn/server/helpers";

vi.mock("server-only", () => ({}));

import {
  approvalPasskeyAuthenticationOptions,
  approvalWebAuthnChallenge,
  approvalPasskeyRegistrationOptions,
  isApprovedApprovalPasskey,
  isRetiredRsaApprovalPasskey,
  parseApprovalPasskeys,
  verifyApprovalPasskeyAssertion,
  verifyApprovalPasskeyRegistration,
} from "@/src/lib/sensitive-actions/webauthn";

import { authenticator } from "./approval-webauthn-fixture";

const origin = "https://www.withmurph.ai";
const message = "Synthetic member/session/action-bound approval challenge";


describe("WebAuthn action approval cryptographic boundary", () => {
  it("requires UV and restricts authentication to enrolled credentials", async () => {
    const { credential } = authenticator();
    const options = await approvalPasskeyAuthenticationOptions({ credentials: [credential], message, origin });
    expect(options).toMatchObject({
      rpId: "www.withmurph.ai", userVerification: "required", allowCredentials: [{ id: credential.id }],
    });
    const registration = await approvalPasskeyRegistrationOptions({ credentials: [credential], memberId: "synthetic-member", message, origin });
    expect(registration.authenticatorSelection?.userVerification).toBe("required");
    expect(registration.pubKeyCredParams.map(({ alg }) => alg)).toEqual([-49, -48, -50, -8, -7]);
    expect(registration.excludeCredentials).toMatchObject([{ id: credential.id }]);
    expect(registration.user.name).toBe("Murph");
    expect(options.challenge).toBe(approvalWebAuthnChallenge(message));
    expect(registration.challenge).toBe(approvalWebAuthnChallenge(message));
  });

  it.each([COSEALG.ES256, COSEALG.EdDSA, COSEALG.ML_DSA_44, COSEALG.ML_DSA_65, COSEALG.ML_DSA_87] as const)("verifies registration and a signed assertion for COSE alg %i", async (alg) => {
    const fixture = authenticator(message, origin, alg);
    const registration = await approvalPasskeyRegistrationOptions({ credentials: [], memberId: "synthetic-member", message, origin });
    const credential = await verifyApprovalPasskeyRegistration({ response: fixture.registration(true, registration.challenge), message, origin });
    expect(credential).toEqual(fixture.credential);
    const authentication = await approvalPasskeyAuthenticationOptions({ credentials: [credential], message, origin });
    await expect(verifyApprovalPasskeyAssertion({ credentials: [credential], response: fixture.assertion({ challenge: authentication.challenge }), message, origin }))
      .resolves.toEqual([{ ...credential, counter: 1 }]);
  });

  it.each([
    ["mismatched key type", COSEALG.ES256, 1, 3],
    ["wrong P-256 curve", COSEALG.ES256, -1, 2],
    ["short P-256 x", COSEALG.ES256, -2, Buffer.alloc(31)],
    ["off-curve P-256 point", COSEALG.ES256, -3, Buffer.alloc(32)],
    ["wrong Ed25519 curve", COSEALG.EdDSA, -1, 4],
    ["short Ed25519 x", COSEALG.EdDSA, -2, Buffer.alloc(31)],
    ["wrong ML-DSA key type", COSEALG.ML_DSA_65, 1, 1],
    ["short ML-DSA-44 public key", COSEALG.ML_DSA_44, -1, Buffer.alloc(1311)],
    ["oversized ML-DSA-65 public key", COSEALG.ML_DSA_65, -1, Buffer.alloc(1953)],
    ["short ML-DSA-87 public key", COSEALG.ML_DSA_87, -1, Buffer.alloc(2591)],
  ] as const)("rejects %s at registration and in stored credentials", async (_, alg, label, value) => {
    const fixture = authenticator(message, origin, alg);
    const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array>>(Buffer.from(fixture.credential.publicKey, "base64url"));
    const credential = { ...fixture.credential, publicKey: Buffer.from(isoCBOR.encode(key.set(label, value))).toString("base64url") };
    expect(isApprovedApprovalPasskey(credential)).toBe(false);
    expect(isRetiredRsaApprovalPasskey(credential)).toBe(false);
    await expect(verifyApprovalPasskeyRegistration({ response: fixture.registration(true, undefined, credential), message, origin }))
      .rejects.toThrow(/invalid public key/u);
  });

  it("rejects RSA registration and valid RSA assertions, including on mixed accounts", async () => {
    const rsa = authenticator(message, origin, COSEALG.RS256);
    const approved = authenticator();
    const credentials = [rsa.credential, approved.credential];
    await expect(verifyApprovalPasskeyRegistration({ message, origin, response: rsa.registration() }))
      .rejects.toThrow(/Unexpected public key alg "-257"/u);
    const response = rsa.assertion();
    await expect(verifyAuthenticationResponse({
      response, expectedChallenge: approvalWebAuthnChallenge(message), expectedOrigin: origin, expectedRPID: new URL(origin).hostname,
      credential: { ...rsa.credential, publicKey: Buffer.from(rsa.credential.publicKey, "base64url") },
    })).resolves.toMatchObject({ verified: true });
    for (const stored of [[rsa.credential], credentials]) {
      await expect(verifyApprovalPasskeyAssertion({ credentials: stored, message, origin, response })).rejects.toThrow(/no longer available/u);
    }
    expect(() => approvalPasskeyAuthenticationOptions({ credentials: [rsa.credential], message, origin })).toThrow(/approved passkey/u);
    const options = await approvalPasskeyAuthenticationOptions({ credentials, message, origin });
    expect(options.allowCredentials?.map(({ id }) => id)).toEqual([approved.credential.id]);
    await expect(verifyApprovalPasskeyAssertion({ credentials, message, origin, response: approved.assertion() }))
      .resolves.toEqual([rsa.credential, { ...approved.credential, counter: 1 }]);
  });

  it("recognizes only explicit RSA algorithms as retired and fails closed on unreadable keys", async () => {
    const rsa = authenticator(message, origin, COSEALG.RS256);
    const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array>>(Buffer.from(rsa.credential.publicKey, "base64url"));
    for (const alg of [-257, -258, -259, -37, -38, -39, -65535]) {
      const publicKey = Buffer.from(isoCBOR.encode(key.set(3, alg))).toString("base64url");
      expect(isRetiredRsaApprovalPasskey({ ...rsa.credential, publicKey })).toBe(true);
    }
    const rsaWithTrailingData = Buffer.concat([isoCBOR.encode(key.set(3, -257)), Buffer.from([0xff])]);
    const missingRsaParameters = isoCBOR.encode(new Map([[1, 3], [3, -257]]));
    for (const bytes of [isoCBOR.encode(key.set(3, -12345)), Buffer.from([0xff]), rsaWithTrailingData, missingRsaParameters]) {
      const credential = { ...rsa.credential, publicKey: Buffer.from(bytes).toString("base64url") };
      expect(isRetiredRsaApprovalPasskey(credential)).toBe(false);
      expect(isApprovedApprovalPasskey(credential)).toBe(false);
      await expect(verifyApprovalPasskeyAssertion({ credentials: [credential], message, origin, response: rsa.assertion() })).rejects.toThrow(/no longer available/u);
    }
  });

  it.each([
    ["zero modulus", -1, Buffer.alloc(256)],
    ["short modulus", -1, Buffer.alloc(255, 0xff)],
    ["leading zero padding", -1, Buffer.concat([Buffer.alloc(1), Buffer.alloc(256, 0xff)])],
    ["modulus without its high bit", -1, Buffer.alloc(256, 0x7f)],
    ["zero exponent", -2, Buffer.alloc(3)],
    ["unit exponent", -2, Buffer.from([1])],
    ["even exponent", -2, Buffer.from([1, 0, 2])],
  ] as const)("rejects retired RSA with a %s", (_, label, value) => {
    const { credential } = authenticator(message, origin, COSEALG.RS256);
    const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array>>(Buffer.from(credential.publicKey, "base64url"));
    const publicKey = Buffer.from(isoCBOR.encode(key.set(label, value))).toString("base64url");
    expect(isRetiredRsaApprovalPasskey({ ...credential, publicKey })).toBe(false);
  });

  it("rejects additional enrollment with a full set of eight credentials", () => {
    const rsa = authenticator(message, origin, COSEALG.RS256).credential;
    const credentials = Array.from({ length: 8 }, (_, i) => ({ ...rsa, id: Buffer.from([i]).toString("base64url") }));
    const input = { credentials, memberId: "full-account", message, origin };
    expect(() => approvalPasskeyRegistrationOptions(input)).toThrow(/eight approval passkeys/u);
  });

  it("rejects registration and a valid signature without user verification", async () => {
    const fixture = authenticator();
    await expect(verifyApprovalPasskeyRegistration({ response: fixture.registration(false), message, origin })).rejects.toThrow();
    await expect(verifyApprovalPasskeyAssertion({ credentials: [fixture.credential], response: fixture.assertion({ uv: false }), message, origin })).rejects.toThrow();
  });

  it.each([
    { customMessage: "Another member/session/action" },
    { customOrigin: "https://untrusted.example" },
  ])("rejects a signed assertion for another binding or origin: %j", async (options) => {
    const fixture = authenticator();
    await expect(verifyApprovalPasskeyAssertion({ credentials: [fixture.credential], response: fixture.assertion(options), message, origin })).rejects.toThrow();
  });

  it("rejects removed credentials and replayed increasing counters", async () => {
    const fixture = authenticator();
    const response = fixture.assertion();
    await expect(verifyApprovalPasskeyAssertion({ credentials: [], response, message, origin })).rejects.toThrow();
    await expect(verifyApprovalPasskeyAssertion({ credentials: [{ ...fixture.credential, counter: 1 }], response, message, origin })).rejects.toThrow();
  });

  it("accepts counterless synced passkeys without treating counters as the replay owner", async () => {
    const fixture = authenticator();
    await expect(verifyApprovalPasskeyAssertion({ credentials: [fixture.credential], response: fixture.assertion({ counter: 0 }), message, origin }))
      .resolves.toEqual([fixture.credential]);
    // The composed service must consume the bound challenge once even when
    // the authenticator intentionally reports a zero signature counter.
  });

  it("bounds persisted credentials and rejects duplicate or malformed state", () => {
    const { credential } = authenticator();
    expect(parseApprovalPasskeys(JSON.stringify([credential]))).toEqual([credential]);
    for (const invalid of [[], [credential, credential], [{ ...credential, counter: -1 }], [{ ...credential, publicKey: "not base64!" }]]) {
      expect(() => parseApprovalPasskeys(JSON.stringify(invalid))).toThrow();
    }
  });

  it("stores a COSE ML-DSA key at the 8192-character limit and rejects the next byte", () => {
    const { credential } = authenticator(message, origin, COSEALG.ML_DSA_65);
    const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array>>(Buffer.from(credential.publicKey, "base64url"));
    // Include a COSE key ID (label 2) to exercise the storage boundary with a complete public key.
    const overhead = isoCBOR.encode(key.set(2, Buffer.alloc(256))).length - 256;
    const withLength = (length: number) => ({
      ...credential, publicKey: Buffer.from(isoCBOR.encode(key.set(2, Buffer.alloc(length - overhead)))).toString("base64url"),
    });
    const large = withLength(6144);
    expect(large.publicKey).toHaveLength(8192);
    expect(isApprovedApprovalPasskey(large)).toBe(true);
    expect(parseApprovalPasskeys(JSON.stringify([large]))).toEqual([large]);
    expect(() => parseApprovalPasskeys(JSON.stringify([withLength(6145)]))).toThrow();
  });
});

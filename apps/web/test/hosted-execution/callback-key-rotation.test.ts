import { generateKeyPairSync } from "node:crypto";
import { readHostedCloudflareCallbackKeyring } from "../../src/lib/hosted-execution/environment";

import {
  createHostedWebCallbackSignatureHeaders,
  parseCallbackVerificationKey,
} from "@murphai/hosted-execution/auth";
import {
  HOSTED_EXECUTION_SIGNATURE_HEADER,
  HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER,
  HOSTED_EXECUTION_USER_ID_HEADER,
} from "@murphai/hosted-execution/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  requireHostedCloudflareCallbackJsonRequest,
  requireHostedCloudflareCallbackRequest,
  requireHostedCloudflareSystemCallbackRequest,
} from "../../src/lib/hosted-execution/cloudflare-callback-auth";

const previous = generateKeyPairSync("ml-dsa-65");
const pq = generateKeyPairSync("ml-dsa-65");
const keys = { v1: previous, v2: pq };
const keyring = {
  v1: previous.publicKey.export({ format: "jwk" }),
  v2: pq.publicKey.export({ format: "jwk" }),
};
const options = { maxBodyBytes: 128, nonceStore: { consumeHostedCallbackRequestNonce: vi.fn(async () => true) } };

async function signedRequest(keyId: keyof typeof keys) {
  const url = new URL("https://web.invalid/callback?batch=4");
  const payload = "sample";
  const environment = { keyId, privateKeyJwkJson: JSON.stringify(keys[keyId].privateKey.export({ format: "jwk" })) };
  const headers = await createHostedWebCallbackSignatureHeaders({
    environment, method: "POST", path: url.pathname, search: url.search, payload,
  });
  return new Request(url, { method: "POST", headers, body: payload });
}

beforeEach(() => {
  vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_KEY_ID", "v2");
  vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK", JSON.stringify({
    ext: true, key_ops: ["verify"], ...Object.fromEntries(Object.entries(keyring.v2).reverse()),
  }));
  vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify(keyring));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  options.nonceStore.consumeHostedCallbackRequestNonce.mockClear();
});

it.each(["v1", "v2"] as const)("accepts Worker callbacks from %s during overlap", async (keyId) => {
  await expect(requireHostedCloudflareSystemCallbackRequest(await signedRequest(keyId), options)).resolves.toBe(keyId);
});

it.each(["v1", "v2"] as const)("rejects signatures from %s under the other key's id", async (keyId) => {
  const request = await signedRequest(keyId);
  request.headers.set(HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER, keyId === "v1" ? "v2" : "v1");
  const verify = vi.spyOn(crypto.subtle, "verify");
  await expect(requireHostedCloudflareSystemCallbackRequest(request, options)).rejects.toMatchObject({ httpStatus: 401 });
  expect(verify).toHaveBeenCalledOnce();
  expect(options.nonceStore.consumeHostedCallbackRequestNonce).not.toHaveBeenCalled();
});

it("reuses parsed keys until the verification configuration changes", () => {
  const first = readHostedCloudflareCallbackKeyring();
  expect(readHostedCloudflareCallbackKeyring()).toBe(first);
  vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify({ v2: keyring.v2 }));
  const rotated = readHostedCloudflareCallbackKeyring();
  expect(rotated).not.toBe(first);
  expect(rotated.has("v1")).toBe(false);
});

it("rejects a key id absent from the trusted keyring", async () => {
  const request = await signedRequest("v2");
  request.headers.set(HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER, "constructor");
  await expect(requireHostedCloudflareSystemCallbackRequest(request, options)).rejects.toMatchObject({ httpStatus: 401 });
  expect(options.nonceStore.consumeHostedCallbackRequestNonce).not.toHaveBeenCalled();
});

it.each(["v1", "v2"] as const)("rejects malformed %s signatures before reading or encoding the body", async (keyId) => {
  const request = await signedRequest(keyId);
  const clone = vi.spyOn(request, "clone");
  const verify = vi.spyOn(crypto.subtle, "verify");
  const length = 3309;
  const valid = request.headers.get(HOSTED_EXECUTION_SIGNATURE_HEADER)!;
  const limits = { ...options, maxBodyBytes: 0 };
  for (const signature of [
    Buffer.alloc(64).toString("base64url"), Buffer.alloc(length - 1).toString("base64url"), Buffer.alloc(length + 1).toString("base64url"),
    "!" + valid.slice(1),
  ]) {
    request.headers.set(HOSTED_EXECUTION_SIGNATURE_HEADER, signature);
    request.headers.delete(HOSTED_EXECUTION_USER_ID_HEADER);
    await expect(requireHostedCloudflareSystemCallbackRequest(request, limits)).rejects.toMatchObject({ httpStatus: 401 });
    request.headers.set(HOSTED_EXECUTION_USER_ID_HEADER, "member_test");
    await expect(requireHostedCloudflareCallbackJsonRequest(request, limits)).rejects.toMatchObject({ httpStatus: 401 });
    await expect(requireHostedCloudflareCallbackRequest(request, { ...limits, payloadText: "sample" })).rejects.toMatchObject({ httpStatus: 401 });
  }
  expect(request.bodyUsed).toBe(false);
  expect(clone).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(options.nonceStore.consumeHostedCallbackRequestNonce).not.toHaveBeenCalled();
});

it.each(["d", "priv"])("rejects the presence of %s in either source of public keys", async (component) => {
  const request = await signedRequest("v2");
  for (const jwk of Object.values(keyring)) {
    expect(() => parseCallbackVerificationKey({ ...jwk, [component]: undefined }, "key")).toThrow("private key component");
    const invalid = { ...jwk, [component]: "" };
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify(keyring));
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK", JSON.stringify(invalid));
    await expect(requireHostedCloudflareSystemCallbackRequest(request, options)).rejects.toThrow("private key component");
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK", JSON.stringify(keyring.v2));
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify({ old: invalid }));
    await expect(requireHostedCloudflareSystemCallbackRequest(request, options)).rejects.toThrow("private key component");
  }
});

it("rejects malformed ML-DSA-65 public material on an overlapping key", async () => {
  const request = await signedRequest("v2");
  for (const pub of ["AA", "A".repeat(2602) + "B"]) {
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify({ old: { ...keyring.v2, pub } }));
    await expect(requireHostedCloudflareSystemCallbackRequest(request, options)).rejects.toThrow("ML-DSA-65 public key");
  }
});

it("rejects a different ML-DSA-65 public key under the current id", async () => {
  const request = await signedRequest("v2");
  vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify({ v2: keyring.v1 }));
  await expect(requireHostedCloudflareSystemCallbackRequest(request, options)).rejects.toThrow("must match");
});

import { timingSafeEqual } from "node:crypto";
import {
  assertRuntimeRootWrapContext, hostedCryptoSha256, parseRuntimeRootRewrapRequest, RUNTIME_ROOT_REWRAP_PATH,
  RUNTIME_ROOT_REWRAP_SCHEMA, runtimeRootRewrapReceiptPayload, type RuntimeRootRewrapRequest,
} from "@murphai/cloudflare-hosted-control/runtime-root-rewrap";
import { parsePrivateCallbackSigningJwk, signCallbackPayload } from "@murphai/hosted-execution/auth";
import { RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import {
  hostedRecipientPublicMaterial, selectHostedRecipientPrivateKeyForDecrypt,
  unwrapHostedDomainRootKeyForRecipient, wrapHostedDomainRootKeyForRecipient,
} from "@murphai/runtime-state";

import type { HostedExecutionEnvironment } from "../../env.ts";
import { verifyWorkerDomainRootAuthority, workerAutomationPrivateKeyring } from "../../hosted-crypto/runtime-crypto-context.ts";
import { readJsonObject } from "../../json.ts";
import type { WorkerRouteContext } from "../../worker-routes/shared.ts";
import { matchExactPath, type DeclarativeRoute } from "../routes.ts";

type RewrapEnvironment = Pick<HostedExecutionEnvironment, "hostedCrypto" | "webCallbackSigning">;

export const runtimeRootRewrapRoute: DeclarativeRoute<WorkerRouteContext> = {
  name: "rewrap-decrypt-only-runtime-root",
  authorization: "vercel-oidc",
  match: matchExactPath(RUNTIME_ROOT_REWRAP_PATH),
  methods: ["POST"],
  noStore: true,
  wrongMethodResponse: "method-not-allowed",
  handle: ({ request, environment }) => handleRuntimeRootRewrap(request, environment),
};

export async function handleRuntimeRootRewrap(request: Request, environment: RewrapEnvironment) {
  try {
    const body = parseRuntimeRootRewrapRequest(await readJsonObject(request, { limitBytes: 16 * 1024 }));
    const { privateKeyJwkJson, keyId } = environment.webCallbackSigning;
    if (parsePrivateCallbackSigningJwk(privateKeyJwkJson).kty !== "AKP") throw new Error("ML-DSA-65 callback key required.");
    const wrap = await rewrapRuntimeRoot(body, environment.hostedCrypto);
    const signature = await signCallbackPayload(privateKeyJwkJson, runtimeRootRewrapReceiptPayload(body.capability, wrap));
    return Response.json({
      schema: RUNTIME_ROOT_REWRAP_SCHEMA, wrap,
      receipt: { signingKeyId: keyId, alg: "ML-DSA-65", signature: Buffer.from(signature).toString("base64url") },
    });
  } catch (error) {
    // Parser and crypto errors may include submitted values. Keep them inside the Worker.
    return Response.json({ error: "Runtime root rewrap rejected." }, {
      status: error instanceof RequestBodyTooLargeError ? 413 : 400,
    });
  }
}

async function rewrapRuntimeRoot({ capability, envelope }: RuntimeRootRewrapRequest, env: RewrapEnvironment["hostedCrypto"]) {
  if (capability.env !== env.HOSTED_CRYPTO_ENV || capability.targetRecipientKeyId !== env.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID) {
    throw new Error("Invalid runtime rewrap environment or target.");
  }
  const [wrap] = envelope.wraps;
  if (envelope.wraps.length !== 1 || wrap?.kind !== "p256-ecdh-aesgcm" || wrap.recipientKeyId !== capability.sourceRecipientKeyId) {
    throw new Error("Invalid runtime rewrap source.");
  }
  assertRuntimeRootWrapContext(wrap, capability);
  if (!env.HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION) throw new Error("Runtime rewrap requires a configured authority version.");
  await verifyWorkerDomainRootAuthority(envelope, env);

  const keyring = workerAutomationPrivateKeyring(env);
  const recipient = "cloudflare-automation-secret";
  const source = selectHostedRecipientPrivateKeyForDecrypt({ keyring, recipient, recipientKeyId: capability.sourceRecipientKeyId });
  const target = selectHostedRecipientPrivateKeyForDecrypt({ keyring, recipient, recipientKeyId: capability.targetRecipientKeyId });
  if (source.status !== "decrypt_only" || source.privateJwk.kty !== "EC"
    || target.status !== "active" || target.privateJwk.kty !== "AKP") {
    throw new Error("Runtime rewrap requires decrypt-only P-256 and active ML-KEM-768 keys.");
  }
  const targetPublicJwk = hostedRecipientPublicMaterial(target.privateJwk);
  if (hostedCryptoSha256(targetPublicJwk) !== capability.targetPublicKeySha256) {
    throw new Error("Runtime rewrap target public key digest mismatch.");
  }

  const rootKey = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: source.privateJwk, wrap });
  let verifiedRootKey: Uint8Array | undefined;
  try {
    if (rootKey.byteLength !== 32) throw new Error("Invalid runtime root length.");
    const replacement = await wrapHostedDomainRootKeyForRecipient({
      encryptionContext: wrap.encryptionContext, recipient, recipientKeyId: target.recipientKeyId,
      recipientPublicJwk: targetPublicJwk, rootKey,
    });
    verifiedRootKey = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: target.privateJwk, wrap: replacement });
    if (!timingSafeEqual(rootKey, verifiedRootKey)) throw new Error("Runtime rewrap verification failed.");
    return replacement;
  } finally {
    rootKey.fill(0);
    verifiedRootKey?.fill(0);
  }
}

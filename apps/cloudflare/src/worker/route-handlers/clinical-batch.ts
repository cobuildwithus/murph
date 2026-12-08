import { Buffer } from "node:buffer";
import { CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS, matchCloudflareHostedControlUserRoutePath } from "@murphai/cloudflare-hosted-control/routes";
import { RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import { hostedAppleClinicalObjectKey } from "@murphai/hosted-execution/storage-paths";
import { buildHostedStorageAad } from "../../crypto-context.ts";
import { encryptHostedStorageEnvelope, readEncryptedR2Payload } from "../../crypto.ts";
import { jsonError, readRequestBodyBytes } from "../../json.ts";
import { resolveHostedExecutionUserCryptoContext, type WorkerRouteContext } from "../../worker-routes/shared.ts";
import { requireBoundInternalRouteUser } from "../auth.ts";
import { decodeRouteParam } from "../route-utils/route-params.ts";
import type { DeclarativeRoute } from "../routes.ts";

const operations = ["clinicalBatchBegin", "clinicalBatchStage", "clinicalBatchRead", "clinicalBatchDelete"] as const;
const scope = "apple-health-clinical";
const headers = { "Cache-Control": "no-store" };

export const clinicalBatchRoutes: readonly DeclarativeRoute<WorkerRouteContext>[] = operations.map(operation => ({
  name: operation, authorization: "vercel-oidc", authorizeBeforeMethod: true,
  beforeMethod: (context, params) => requireBoundInternalRouteUser(context, params, operation),
  methods: [CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS[operation].method],
  match: path => matchCloudflareHostedControlUserRoutePath(operation, path),
  wrongMethodResponse: "method-not-allowed",
  async handle(context, params) {
    const userId = decodeRouteParam(params.userId);
    const stageId = context.request.headers.get("x-murph-clinical-stage");
    if (!stageId || !/^[a-f0-9]{32}$/u.test(stageId)) return jsonError("Invalid clinical stage.", 400);
    const key = hostedAppleClinicalObjectKey(userId, stageId);
    const bucket = context.env.BUNDLES;
    if (operation === "clinicalBatchBegin") {
      if (!bucket.createMultipartUpload) throw new Error("Clinical upload preparation unavailable.");
      const upload = await bucket.createMultipartUpload(key);
      return Response.json({ uploadId: upload.uploadId }, { headers });
    }
    if (operation === "clinicalBatchDelete") {
      if (!bucket.delete) throw new Error("Clinical stage deletion unavailable.");
      await bucket.delete(key);
      return Response.json({ deleted: true }, { headers });
    }
    const root = await resolveHostedExecutionUserCryptoContext({ bucket, domain: "ingress", environment: context.environment, userId });
    const aad = buildHostedStorageAad({ purpose: scope, userId, objectKey: key });
    const storage = { aad, bucket, cryptoKey: root.rootKey, key, scope } as const;
    if (operation === "clinicalBatchRead") {
      const bytes = await readEncryptedR2Payload({ ...storage, callerLabel: "Clinical batch", cryptoKeysById: root.keysById,
        expectedKeyId: root.rootKeyId, resolveCryptoKeyById: root.resolveKeyById });
      return bytes ? Response.json({ body: Buffer.from(bytes).toString("base64") }, { headers }) : jsonError("Stage expired.", 404);
    }
    try {
      const plaintext = await readRequestBodyBytes(context.request, { limitBytes: 1_048_576 });
      if (!plaintext.byteLength) return jsonError("Empty clinical batch.", 400);
      const uploadId = context.request.headers.get("x-murph-clinical-upload");
      if (!uploadId || !bucket.resumeMultipartUpload) return jsonError("Clinical upload unavailable.", 400);
      const envelope = await encryptHostedStorageEnvelope({ aad, key: root.rootKey, keyId: root.rootKeyId, plaintext, scope });
      const upload = bucket.resumeMultipartUpload(key, uploadId);
      await upload.complete([await upload.uploadPart(1, JSON.stringify(envelope))]);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) return jsonError("Clinical batch exceeds limit.", 413);
      throw error;
    }
    return Response.json({ stageId }, { headers });
  },
}));

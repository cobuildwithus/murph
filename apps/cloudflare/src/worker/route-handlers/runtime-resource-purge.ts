import { hostedAppleClinicalUserPrefix } from "@murphai/hosted-execution/storage-paths";
import { readOptionalJsonInput } from "../route-utils/json-body.ts";
import { parseInput, RequestInputError } from "@murphai/hosted-execution/request-input";
import { workspaceSnapshotBucket } from "../../workspace-snapshot-local-s3.ts";
import { retireRecapMediaObject, retireProgressPicObject } from "../../recap-media-store.ts";
import {
  abortRuntimeMultipartUpload,
  retryCloudflareR2TransientOperation,
} from "../../runtime-object-upload.ts";
import { parseHostedRuntimeResourcePurge } from "@murphai/hosted-execution/runtime-resource-purge";
import { readHostedExecutionSnapshotBaseRef, readHostedExecutionSnapshotDeltaRef, readHostedExecutionSnapshotHotRef } from "@murphai/hosted-execution/parsers";
import { matchCloudflareHostedControlUserRoutePath } from "@murphai/cloudflare-hosted-control/routes";
import { hostedPrivateMediaUserPrefix, hostedBrowserVaultReplicaUserPrefix, hostedMediaUserPrefix, hostedWorkspaceSnapshotUserPrefix } from "../../storage-paths.ts";
import { listHostedBrowserVaultReplicaSiblingObjectKeys } from "../../browser-vault-store.ts";
import { deleteLegacyHostedBundle } from "../../bundle-gc.ts";
import { loadRunnerStores } from "../../user-runner/runner-stores.ts";
import { json } from "../../json.ts";
import { readHostedExecutionEnvironment } from "../../env.ts";
import { asWorkerStringEnvironment } from "../../worker-contracts.ts";
import type { WorkerRouteContext } from "../../worker-routes/shared.ts";
import { requireBoundInternalRouteUser } from "../auth.ts";
import type { DeclarativeRoute } from "../routes.ts";
import { decodeRouteParam } from "../route-utils/route-params.ts";

export const runtimeResourcePurgeRoutes: readonly DeclarativeRoute<WorkerRouteContext>[] = [{
  authorizeBeforeMethod: true, authorization: "vercel-oidc",
  beforeMethod(context, params) { return requireBoundInternalRouteUser(context, params, "runtime-resource-purge"); },
  async handle(context, params) {
    const userId = decodeRouteParam(params.userId);
    const resource = parseInput(await readOptionalJsonInput(context.request, { limitBytes: 16 * 1024 }), parseHostedRuntimeResourcePurge);
    await purgeHostedRuntimeResource({ source: context.env, userId, resource });
    return json({ deleted: true });
  },
  match: pathname => matchCloudflareHostedControlUserRoutePath("runtimeResourcePurge", pathname),
  methods: ["POST"], name: "runtime-resource-purge", wrongMethodResponse: "method-not-allowed",
}];

export async function purgeHostedRuntimeResource(input: {
  source: Pick<WorkerRouteContext["env"], "BUNDLES"> & Readonly<Record<string, unknown>>; userId: string; resource: ReturnType<typeof parseHostedRuntimeResourcePurge>;
}): Promise<void> {
  const bucket = workspaceSnapshotBucket(input.source);
  if (!bucket.delete) throw new Error("Runtime resource deletion is unavailable.");
  const resource = parseHostedRuntimeResourcePurge(input.resource);
  if (resource.kind === "game_progress_pic") {
    await retireProgressPicObject({ bucket: input.source.BUNDLES, userId: input.userId, objectKey: resource.objectKey });
    return;
  }
  if (resource.kind === "game_recap") {
    await retireRecapMediaObject({ bucket: input.source.BUNDLES, userId: input.userId, objectKey: resource.objectKey });
    return;
  }
  if (resource.kind === "multipart") {
    const clinicalPrefix = hostedAppleClinicalUserPrefix({ userId: input.userId });
    if (resource.objectKey.startsWith(clinicalPrefix) && /^[a-f0-9]{32}\.enc$/u.test(resource.objectKey.slice(clinicalPrefix.length))) {
      const staging = input.source.BUNDLES;
      if (!staging.resumeMultipartUpload) throw new Error("Clinical upload recovery unavailable.");
      await abortRuntimeMultipartUpload(staging.resumeMultipartUpload(resource.objectKey, resource.uploadId));
      return;
    }
    if (!bucket.resumeMultipartUpload) throw new Error("Runtime multipart recovery is unavailable.");
    const prefixes = await Promise.all([hostedMediaUserPrefix({ userId: input.userId }), hostedPrivateMediaUserPrefix({ userId: input.userId }), hostedBrowserVaultReplicaUserPrefix({ userId: input.userId }), hostedWorkspaceSnapshotUserPrefix({ userId: input.userId })]);
    if (!prefixes.some(prefix => resource.objectKey.startsWith(prefix) && !resource.objectKey.slice(prefix.length).includes("/"))) throw new RequestInputError("Multipart upload is outside the member namespace.");
    await abortRuntimeMultipartUpload(bucket.resumeMultipartUpload(resource.objectKey, resource.uploadId));
    return;
  }
  if (resource.kind === "legacy_snapshot") {
    const stores = await loadRunnerStores({
      bucket,
      env: readHostedExecutionEnvironment(asWorkerStringEnvironment(input.source)),
      userId: input.userId,
    });
    const refs = [readHostedExecutionSnapshotBaseRef(resource.snapshotRef), readHostedExecutionSnapshotHotRef(resource.snapshotRef), readHostedExecutionSnapshotDeltaRef(resource.snapshotRef)];
    for (const ref of refs) {
      if (ref) await deleteLegacyHostedBundle({
        bucket,
        key: stores.crypto.rootKey,
        keyId: stores.crypto.rootKeyId,
        keysById: stores.crypto.keysById,
        resolveKeyById: stores.crypto.resolveKeyById,
        ref,
        userId: input.userId,
      });
    }
    return;
  }
  const prefix = await (resource.kind === "snapshot" ? hostedWorkspaceSnapshotUserPrefix : resource.kind === "media" ? hostedMediaUserPrefix : hostedBrowserVaultReplicaUserPrefix)({ userId: input.userId });
  if (!resource.objectKey.startsWith(prefix) || resource.objectKey.slice(prefix.length).includes("/")) throw new RequestInputError("Runtime resource purge is outside the member namespace.");
  const keys = resource.kind === "replica" ? [resource.objectKey, ...parseInput(resource.objectKey, () => listHostedBrowserVaultReplicaSiblingObjectKeys(resource.objectKey))] : resource.objectKey;
  await retryCloudflareR2TransientOperation({
    operationPrefix: "delete",
    run: () => bucket.delete!(keys),
  });
}

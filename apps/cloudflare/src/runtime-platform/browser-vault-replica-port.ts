import {
  parseHostedBrowserVaultReplicaPublishResponse,
  parseHostedBrowserVaultReplicaRef,
} from "@murphai/hosted-execution/parsers";

import { CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS } from "../internal-hosts.ts";
import type { HostedWorkspaceCheckpointBridgeAuthority } from "./authority-headers.ts";
import { requireHostedRuntimeWriteFenceHeaders } from "./authority-headers.ts";
import { fetchHostedJson, readRequiredField } from "./hosted-http.ts";
import {
  fetchHostedWebControlPlaneJson,
  HOSTED_RUNNER_WEB_CONTROL_ROUTES,
  type HostedWebControlTransport,
} from "./web-control-transport.ts";

export function createCloudflareBrowserVaultReplicaPort(input: {
  boundUserId: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  transport: HostedWebControlTransport | null;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority;
}) {
  return {
    ...(input.transport
      ? {
          async publishRef(publishInput: {
            replicaRef: NonNullable<ReturnType<typeof parseHostedBrowserVaultReplicaRef>>;
            signal?: AbortSignal | null;
          }) {
            const payload = await fetchHostedWebControlPlaneJson({
              body: {
                replicaRef: publishInput.replicaRef,
              },
              boundUserId: input.boundUserId,
              description: "Hosted browser-vault replica publish",
              fetchImpl: input.fetchImpl,
              headers: await createHostedBrowserVaultReplicaPublishHeaders({
                workspaceCheckpointBridge: input.workspaceCheckpointBridge,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.browserVaultReplicaPublish,
              signal: publishInput.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: input.transport!,
              acceptedStatuses: [404, 409],
            });

            return parseHostedBrowserVaultReplicaPublishResponse(payload);
          },
        }
      : {}),
    async write(writeInput: {
      replica: unknown;
      replacedReplicaRef?: NonNullable<ReturnType<typeof parseHostedBrowserVaultReplicaRef>> | null;
      serializedReplicaJson?: string;
      signal?: AbortSignal | null;
    }) {
      const replicaJson = writeInput.serializedReplicaJson ?? JSON.stringify(writeInput.replica);
      // Same bytes as JSON.stringify({ replica, replacedReplicaRef }), but the
      // replica JSON is encoded straight into the body instead of re-stringified.
      const rawBody = new Blob([
        '{"replica":',
        replicaJson,
        `,"replacedReplicaRef":${JSON.stringify(writeInput.replacedReplicaRef ?? null)}}`,
      ]);
      const baseHeaders = await createHostedBrowserVaultReplicaWriteHeaders({
        workspaceCheckpointBridge: input.workspaceCheckpointBridge,
      });
      const url = new URL(
        "/replicas",
        `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.browserVaultReplicaStore}/`,
      );
      const send = (jsonBody: Blob, headers: Headers) => fetchHostedJson({
        jsonBody,
        description: "Hosted browser-vault replica write",
        fetchImpl: input.fetchImpl,
        headers,
        method: "POST",
        signal: writeInput.signal ?? null,
        timeoutMs: input.timeoutMs,
        url,
      });
      const compressedBody = await maybeGzipReplicaWriteBody(rawBody);
      let payload: unknown;
      if (compressedBody) {
        const gzipHeaders = new Headers(baseHeaders);
        gzipHeaders.set("content-encoding", "gzip");
        try {
          payload = await send(compressedBody, gzipHeaders);
        } catch (error) {
          if (!isGzipUnsupportedBadRequestError(error)) {
            throw error;
          }
          // Fall back once to uncompressed JSON during a split-version Worker rollout.
          payload = await send(rawBody, baseHeaders);
        }
      } else {
        payload = await send(rawBody, baseHeaders);
      }
      const replicaRef = parseHostedBrowserVaultReplicaRef(
        readRequiredField(payload, "replicaRef"),
        "Hosted browser-vault replica write response.replicaRef",
      );

      if (!replicaRef) {
        throw new TypeError(
          "Hosted browser-vault replica write response.replicaRef must not be null.",
        );
      }

      return replicaRef;
    },
  };
}

const REPLICA_WRITE_GZIP_THRESHOLD_BYTES = 64 * 1024;

async function maybeGzipReplicaWriteBody(rawBody: Blob): Promise<Blob | null> {
  if (rawBody.size < REPLICA_WRITE_GZIP_THRESHOLD_BYTES || typeof CompressionStream !== "function") {
    return null;
  }
  const compressed = await new Response(
    rawBody.stream().pipeThrough(new CompressionStream("gzip")),
  ).blob();
  return compressed.size < rawBody.size ? compressed : null;
}

function isGzipUnsupportedBadRequestError(error: unknown): boolean {
  if (
    typeof error !== "object"
    || error === null
    || !("status" in error)
    || (error as { status?: unknown }).status !== 400
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : "";
  return /not valid JSON|Content-Encoding/i.test(message);
}

export async function createHostedBrowserVaultReplicaWriteHeaders(input: {
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority | null;
}): Promise<Headers> {
  if (!input.workspaceCheckpointBridge) {
    throw new Error("Hosted browser-vault replica write requires a runtime write fence.");
  }
  return await requireHostedRuntimeWriteFenceHeaders(
    input.workspaceCheckpointBridge,
    "Browser-vault replica write",
  );
}

async function createHostedBrowserVaultReplicaPublishHeaders(input: {
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority | null;
}): Promise<Headers> {
  if (!input.workspaceCheckpointBridge) {
    throw new Error("Hosted browser-vault replica publish requires a runtime write fence.");
  }
  return await requireHostedRuntimeWriteFenceHeaders(
    input.workspaceCheckpointBridge,
    "Browser-vault replica publish",
  );
}

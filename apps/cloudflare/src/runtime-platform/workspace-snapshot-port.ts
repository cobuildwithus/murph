import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";

import type {
  HostedRuntimePlatform,
  HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails,
  HostedRuntimeWorkspaceSnapshotRestoreTimingDetails,
  HostedRuntimeWorkspaceSnapshotSessionCompleteResult,
  HostedRuntimeWorkspaceSnapshotSessionStart,
} from "@murphai/assistant-runtime/hosted-runtime-contracts";
import { emitHostedExecutionStructuredLog, readHostedRuntimeSafeErrorText } from "@murphai/hosted-execution";
import { parseHostedWorkspaceCheckpointResponse, parseHostedWorkspaceSnapshotV2Ref } from "@murphai/hosted-execution/parsers";
import type { HostedWorkspaceCheckpointResponse } from "@murphai/hosted-execution/runtime-control";
import {
  buildHostedWorkspaceSnapshotV2FingerprintSha256,
  decodeHostedWorkspaceSnapshotV2DataKey,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_V2_AAD_PURPOSE,
  HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME,
  HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA,
  type HostedWorkspaceSnapshotV2Aad,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";

import {
  CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS,
} from "../internal-hosts.ts";
import {
  encodeHostedWorkspaceSnapshotSha256Base64,
  HOSTED_WORKSPACE_SNAPSHOT_CONTENT_TYPE,
} from "../workspace-snapshot-store.ts";
import {
  isHostedWorkspaceSnapshotAbortFailure,
  restoreEncryptedWorkspaceSnapshot,
  restoreEncryptedWorkspaceSnapshotFromEncryptedStream,
} from "../workspace-snapshot-local.ts";
import {
  requireHostedWorkspaceSnapshotPreparedRestoreForRef,
  type HostedWorkspaceSnapshotPreparedRestore,
} from "../workspace-snapshot-restore-preparation.ts";
import { requireHostedRuntimeWriteFenceHeaders, type HostedWorkspaceCheckpointBridgeAuthority } from "./authority-headers.ts";
import {
  combineAbortSignalsWithCleanup,
  isRetryableHostedRuntimeReplaySafeReadTransportError,
  readHostedRuntimeControlPlaneFetchFailureDiagnostics,
} from "./control-plane-fetch.ts";
import {
  buildHostedWorkspaceSnapshotRestoreLogDetails,
  readHostedRuntimeStepElapsedMs,
  runHostedWorkspaceSnapshotRestoreReplaySafeReadStep,
  runHostedWorkspaceSnapshotRestoreStep,
} from "./diagnostics.ts";
import { readHostedRuntimeResponseBodyChunks } from "./hosted-response-body.ts";
import {
  assertHostedOk,
  fetchHostedResponse,
  fetchHostedJson,
  readRequiredHostedRuntimeObject,
  readRequiredHostedRuntimePositiveInteger,
  readRequiredHostedRuntimeString,
} from "./hosted-http.ts";
import {
  observeHostedWorkspaceSnapshotFetch,
  readHostedWorkspaceSnapshotResponseIds,
} from "./fetch-transport-diagnostics.ts";

const WORKSPACE_SNAPSHOT_READ_IDLE_TIMEOUT_MS = 15_000;
const WORKSPACE_SNAPSHOT_PRESIGN_PUT_MAX_ATTEMPTS = 2;
const WORKSPACE_SNAPSHOT_R2_ERROR_BODY_MAX_BYTES = 16 * 1024;
const WORKSPACE_SNAPSHOT_R2_ERROR_BODY_READ_TIMEOUT_MS = 1_000;
const WORKSPACE_SNAPSHOT_R2_PUT_MAX_ATTEMPTS = 2;
// Space same-key conditional writes by at least one second and leave the retry
// a non-trivial request window inside the original presigned deadline.
const WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MIN_DELAY_MS = 1_000;
const WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MAX_DELAY_MS = 1_500;
const WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MIN_REQUEST_WINDOW_MS = 1_000;
const WORKSPACE_SNAPSHOT_R2_PUT_RETRYABLE_ERROR_CODES = new Set([
  "BadDigest",
  "ClientDisconnect",
  "IncompleteBody",
  "InternalError",
  "ServiceUnavailable",
  "TooManyRequests",
]);
const WORKSPACE_SNAPSHOT_R2_PUT_RETRYABLE_STATUSES = new Set([
  429,
  500,
  502,
  503,
  504,
]);
type HostedWorkspaceSnapshotUploadFailurePhase =
  | "upload_prepare"
  | "upload_presign"
  | "upload_transfer"
  | "upload_receipt";
type HostedWorkspaceSnapshotFailurePhase =
  | HostedWorkspaceSnapshotUploadFailurePhase
  | "session_complete_payload_validation"
  | "session_complete_record_checkpoint"
  | "session_complete_request"
  | "session_complete_response_decode"
  | "session_complete_write_fence_headers"
  | "session_start_payload_validation"
  | "session_start_request"
  | "session_start_response_decode"
  | "session_start_write_fence_headers";
type HostedWorkspaceSnapshotPort = NonNullable<HostedRuntimePlatform["workspaceSnapshotPort"]>;
type HostedWorkspaceSnapshotRestoreRequest =
  Parameters<HostedWorkspaceSnapshotPort["restoreWorkspaceSnapshot"]>[0];
interface RetainedCommittedSnapshotArchive {
  dataKey: string;
  encryptedFilePath: string;
  refFingerprint: string;
  temporaryDirectoryPath: string;
}

export function createCloudflareWorkspaceSnapshotPort(input: {
  boundUserId: string;
  fetchImpl: typeof fetch;
  preparedSnapshotRestore?: HostedWorkspaceSnapshotPreparedRestore | null;
  timeoutMs: number;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority;
}): NonNullable<HostedRuntimePlatform["workspaceSnapshotPort"]> {
  const sessionRuntimeState = new Map<string, {
    headers: Headers;
    managedPart?: { uploadId: string; etag: string };
  }>();
  const readSessionWriteFenceHeaders = async (
    snapshotId: string,
    description: string,
  ): Promise<Headers> => {
    const stored = sessionRuntimeState.get(snapshotId)?.headers;
    if (stored) {
      return new Headers(stored);
    }
    return await requireHostedRuntimeWriteFenceHeaders(
      input.workspaceCheckpointBridge,
      description,
    );
  };
  const rememberManagedSnapshotPart = async (snapshotId: string, uploadId: string | undefined, response: Response): Promise<void> => {
    if (uploadId === undefined) return;
    const etag = response.headers.get("etag");
    if (!etag) throw new Error("Managed snapshot upload did not return a part ETag.");
    const headers = await readSessionWriteFenceHeaders(snapshotId, "Managed snapshot completion");
    sessionRuntimeState.set(snapshotId, { headers, managedPart: { uploadId, etag } });
  };
  // The archive this invocation built and Web committed. A reader of that exact
  // ref restores it with the same fail-closed checks instead of unwrapping,
  // presigning, and downloading the same bytes again.
  let retainedArchive: RetainedCommittedSnapshotArchive | null = null;
  const releaseRetainedArchive = async (): Promise<void> => {
    const released = retainedArchive;
    retainedArchive = null;
    if (released) {
      await rm(released.temporaryDirectoryPath, { force: true, recursive: true });
    }
  };
  const restoreFromRetainedArchive = async (
    request: HostedWorkspaceSnapshotRestoreRequest,
    timing: HostedRuntimeWorkspaceSnapshotRestoreTimingDetails,
  ): Promise<boolean> => {
    const retained = retainedArchive;
    if (
      request.usePreparedRestore !== false
      || retained?.refFingerprint !== buildHostedWorkspaceSnapshotV2FingerprintSha256(request.ref)
    ) {
      return false;
    }
    const startedAt = Date.now();
    try {
      Object.assign(timing, await restoreEncryptedWorkspaceSnapshot({
        dataKey: retained.dataKey,
        durableRoot: request.durableRoot,
        encryptedFilePath: retained.encryptedFilePath,
        extractPaths: request.extractPaths,
        ref: request.ref,
        signal: request.signal ?? null,
      }), {
        localCheckpointArchive: true,
        objectFetchMs: readHostedRuntimeStepElapsedMs(startedAt),
      });
      return true;
    } catch (error) {
      assertHostedWorkspaceSnapshotOperationLive(request.signal);
      // Any miss or verification failure falls back to the canonical R2 read.
      if (retainedArchive === retained) {
        await releaseRetainedArchive().catch(() => undefined);
      }
      emitHostedExecutionStructuredLog({
        component: "hosted.runtime.workspace-snapshot",
        error,
        level: "warn",
        message: "Hosted workspace snapshot local checkpoint archive restore failed; reading R2.",
        phase: "runtime.starting",
        userId: null,
      });
      return false;
    }
  };
  const port: HostedWorkspaceSnapshotPort = {
    async abortSnapshotSession(request) {
      const headers = await readSessionWriteFenceHeaders(
        request.snapshotId,
        "Hosted workspace snapshot session abort",
      );
      try {
        await fetchHostedJson({
          body: {
            objectKey: request.objectKey,
            snapshotId: request.snapshotId,
          },
          description: "Hosted workspace snapshot session abort",
          exposeResponseBodyInError: false,
          fetchImpl: input.fetchImpl,
          headers,
          redactedLogPath: "/workspace-snapshots/REDACTED",
          method: "DELETE",
          timeoutMs: input.timeoutMs,
          url: new URL(
            `/workspace-snapshots/${encodeURIComponent(request.snapshotId)}`,
            `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.workspaceSnapshotStore}/`,
          ),
        });
      } finally {
        sessionRuntimeState.delete(request.snapshotId);
      }
    },

    async completeSnapshotSession(request) {
      const snapshotId = request.ref.snapshotId;
      let headers: Headers;
      try {
        headers = await readSessionWriteFenceHeaders(
          snapshotId,
          "Hosted workspace snapshot complete",
        );
      } catch (error) {
        throw annotateHostedWorkspaceSnapshotFailure({
          error,
          phase: "session_complete_write_fence_headers",
        });
      }
      headers.set("content-type", "application/json; charset=utf-8");
      // Canonical publication and its one exact replay stay non-interruptible
      // once `/complete` starts.
      const body = JSON.stringify({
        archive: request.ref.archive,
        checkpointRequest: request.checkpointRequest,
        objectKey: request.ref.objectKey,
        snapshotId,
        managedPart: sessionRuntimeState.get(snapshotId)?.managedPart,
      });
      const url = new URL(
        `/workspace-snapshots/${encodeURIComponent(snapshotId)}/complete`,
        `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.workspaceSnapshotStore}/`,
      );
      const deadlineMs = Date.now() + input.timeoutMs;
      const complete = async (timeoutMs: number): Promise<unknown> => {
        let response: Response;
        try {
          response = await fetchHostedResponse({
            description: "Hosted workspace snapshot complete",
            fetchImpl: input.fetchImpl,
            init: {
              body,
              headers,
              method: "POST",
            },
            redactedLogPath: "/workspace-snapshots/REDACTED/complete",
            timeoutMs,
            url,
          });
          if (!response.ok) {
            await cancelHostedWorkspaceSnapshotResponseBody(response.body);
          }
          assertHostedOk(response, "Hosted workspace snapshot complete");
        } catch (error) {
          throw annotateHostedWorkspaceSnapshotFailure({
            error,
            phase: "session_complete_request",
            timeoutMs,
          });
        }
        const responseDecodeTimeoutMs = Math.max(0, deadlineMs - Date.now());
        try {
          return await readHostedWorkspaceSnapshotResponsePayload({
            deadlineMs,
            description: "Hosted workspace snapshot complete",
            response,
          });
        } catch (error) {
          throw annotateHostedWorkspaceSnapshotFailure({
            error,
            phase: "session_complete_response_decode",
            timeoutMs: responseDecodeTimeoutMs,
          });
        }
      };
      let payload: unknown;
      try {
        try {
          payload = await complete(Math.max(0, deadlineMs - Date.now()));
        } catch (error) {
          const replayTimeoutMs = deadlineMs - Date.now();
          if (
            replayTimeoutMs <= 0
            || !isRetryableHostedRuntimeReplaySafeReadTransportError(error)
          ) {
            throw error;
          }
          payload = await complete(replayTimeoutMs);
        }
      } finally {
        sessionRuntimeState.delete(snapshotId);
      }
      let completed: HostedRuntimeWorkspaceSnapshotSessionCompleteResult;
      try {
        completed = parseHostedWorkspaceSnapshotCompletePayload(payload);
      } catch (error) {
        throw annotateHostedWorkspaceSnapshotFailure({
          error,
          phase: "session_complete_payload_validation",
        });
      }
      const { checkpoint } = completed;
      if (checkpoint.checkpointed) {
        try {
          await input.workspaceCheckpointBridge.recordCheckpoint?.({
            workspaceVersion: checkpoint.workspace.version,
          });
        } catch (error) {
          throw annotateHostedWorkspaceSnapshotFailure({
            error,
            phase: "session_complete_record_checkpoint",
          });
        }
      }
      return completed;
    },

    async putSnapshotObjectDirect(request) {
      let phase: HostedWorkspaceSnapshotUploadFailurePhase = "upload_prepare";
      try {
        assertHostedWorkspaceSnapshotOperationLive(request.signal);
        if (!Number.isSafeInteger(request.encryptedByteSize) || request.encryptedByteSize <= 0) {
          throw new TypeError("Hosted workspace snapshot encryptedByteSize must be a positive safe integer.");
        }
        const timings: HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails = {};
        const source = await stat(request.sourceFilePath);
        assertHostedWorkspaceSnapshotOperationLive(request.signal);
        if (source.size !== request.encryptedByteSize) {
          throw new Error("Hosted workspace snapshot source file size does not match encryptedByteSize.");
        }
        const presignStartedAt = Date.now();
        // Declared at admission so the Worker can verify publication through R2's
        // ETag instead of reading the stored object back.
        const encryptedMd5 = await readFileMd5Hex(request.sourceFilePath);
        assertHostedWorkspaceSnapshotOperationLive(request.signal);
        phase = "upload_presign";
        const presignedPut = await presignWorkspaceSnapshotPut({
          encryptedByteSize: request.encryptedByteSize,
          encryptedMd5,
          encryptedObjectSha256: request.encryptedObjectSha256,
          fetchImpl: input.fetchImpl,
          headers: await readSessionWriteFenceHeaders(
            request.snapshotId,
            "Hosted workspace snapshot presign PUT",
          ),
          objectKey: request.objectKey,
          signal: request.signal,
          snapshotId: request.snapshotId,
          timeoutMs: input.timeoutMs,
          workspaceCheckpointBridge: input.workspaceCheckpointBridge,
        });
        assertHostedWorkspaceSnapshotOperationLive(request.signal);
        timings.snapshotDirectR2PresignElapsedMs =
          readHostedRuntimeStepElapsedMs(presignStartedAt);
        const expiresAtMs = Date.parse(presignedPut.expiresAt);
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
          throw new Error("Hosted workspace snapshot direct R2 upload URL is expired.");
        }
        const checksumSha256Base64 = encodeHostedWorkspaceSnapshotSha256Base64(
          request.encryptedObjectSha256,
        );
        phase = "upload_transfer";
        const putStartedAt = Date.now();
        const putHeaders = {
          "content-length": String(request.encryptedByteSize),
          "content-type": HOSTED_WORKSPACE_SNAPSHOT_CONTENT_TYPE,
          ...(presignedPut.managedUploadId ? {} : {
          "if-none-match": "*",
          "x-amz-checksum-sha256": checksumSha256Base64,
          "x-amz-meta-encryptedsha256": request.encryptedObjectSha256,
          "x-amz-meta-schema": HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA,
          "x-amz-meta-snapshotid": request.snapshotId,
          }),
        };
        let precedingAttemptWasAmbiguous = false;
        for (
          let attempt = 1;
          attempt <= WORKSPACE_SNAPSHOT_R2_PUT_MAX_ATTEMPTS;
          attempt += 1
        ) {
          assertHostedWorkspaceSnapshotOperationLive(request.signal);
          const putTimeoutMs = expiresAtMs - Date.now();
          if (putTimeoutMs <= 0) {
            throw new Error("Hosted workspace snapshot direct R2 upload URL is expired.");
          }
          const body = Readable.toWeb(
            createReadStream(request.sourceFilePath),
          ) as ReadableStream<Uint8Array>;
          let response: Response;
          try {
            response = await fetchHostedResponse({
              description: "Hosted workspace snapshot direct R2 upload",
              fetchImpl: input.fetchImpl,
              init: {
                body: body as BodyInit,
                duplex: "half",
                headers: putHeaders,
                method: "PUT",
              } as RequestInit & { duplex: "half" },
              redactedLogPath: "/workspace-snapshot-object",
              redactedResponseOrigin: "workspace_snapshot_object",
              signal: request.signal,
              timeoutMs: putTimeoutMs,
              url: new URL(presignedPut.putUrl),
            });
          } catch (error) {
            throwHostedWorkspaceSnapshotInterruptionWhenCausedBySignal(
              error,
              request.signal,
            );
            await cancelHostedWorkspaceSnapshotResponseBody(body);
            const terminalError = new Error(
              "Hosted workspace snapshot direct R2 upload is not resumable after a transport failure; "
              + "abandon this snapshot session and start a fresh snapshot before retrying.",
              { cause: error },
            );
            if (
              request.signal?.aborted
              ||
              attempt >= WORKSPACE_SNAPSHOT_R2_PUT_MAX_ATTEMPTS
              || !isRetryableHostedWorkspaceSnapshotR2TransportFailure(error)
            ) {
              throw terminalError;
            }
            let retryWithinDeadline: boolean;
            try {
              retryWithinDeadline = await waitForHostedWorkspaceSnapshotR2PutRetry({
                expiresAtMs,
                signal: request.signal,
              });
            } catch {
              throw terminalError;
            }
            if (!retryWithinDeadline) {
              throw terminalError;
            }
            precedingAttemptWasAmbiguous = true;
            continue;
          }

          if (response.ok) {
            assertHostedWorkspaceSnapshotOperationLive(request.signal);
            phase = "upload_receipt";
            await rememberManagedSnapshotPart(request.snapshotId, presignedPut.managedUploadId, response);
            timings.snapshotDirectR2PutElapsedMs =
              readHostedRuntimeStepElapsedMs(putStartedAt);
            return timings;
          }
          if (isCompletedAmbiguousDirectPut(response, presignedPut, attempt, precedingAttemptWasAmbiguous)) {
            await cancelHostedWorkspaceSnapshotResponseBody(response.body);
            assertHostedWorkspaceSnapshotOperationLive(request.signal);
            timings.snapshotDirectR2PutElapsedMs =
              readHostedRuntimeStepElapsedMs(putStartedAt);
            return timings;
          }

          const r2FailureDiagnostics =
            await readHostedWorkspaceSnapshotR2FailureDiagnostics({
              response,
              signal: request.signal,
              timeoutMs: Math.min(
                WORKSPACE_SNAPSHOT_R2_ERROR_BODY_READ_TIMEOUT_MS,
                input.timeoutMs,
              ),
            });
          let responseError: unknown;
          try {
            assertHostedOk(response, "Hosted workspace snapshot direct R2 upload");
          } catch (error) {
            responseError = error;
          }
          const terminalError = new Error(
            `Hosted workspace snapshot direct R2 upload is not resumable after HTTP ${response.status}; `
            + "abandon this snapshot session and start a fresh snapshot before retrying.",
            {
              cause: buildHostedWorkspaceSnapshotR2FailureError({
                cause: responseError,
                diagnostics: r2FailureDiagnostics,
                status: response.status,
              }),
            },
          );
          if (
            request.signal?.aborted
            ||
            attempt >= WORKSPACE_SNAPSHOT_R2_PUT_MAX_ATTEMPTS
            || response.status === 412
            || !isRetryableHostedWorkspaceSnapshotR2Response({
              diagnostics: r2FailureDiagnostics,
              status: response.status,
            })
          ) {
            throw terminalError;
          }
          let retryWithinDeadline: boolean;
          try {
            retryWithinDeadline = await waitForHostedWorkspaceSnapshotR2PutRetry({
              expiresAtMs,
              signal: request.signal,
            });
          } catch {
            throw terminalError;
          }
          if (!retryWithinDeadline) {
            throw terminalError;
          }
          precedingAttemptWasAmbiguous = false;
        }

        throw new Error("Hosted workspace snapshot direct R2 upload exhausted its attempt bound.");
      } catch (error) {
        throw annotateHostedWorkspaceSnapshotUploadFailure({ error, phase, signal: request.signal });
      }
    },

    async restoreWorkspaceSnapshot(request) {
      const restoreLogDetails = buildHostedWorkspaceSnapshotRestoreLogDetails({
        ref: request.ref,
        timeoutMs: input.timeoutMs,
      });
      // Per-step timers wrap each restore step at the port level so they capture
      // the TOTAL wall-clock for that step including any replay-safe retries — the
      // latency a user actually waits on. This intentionally differs from the inner
      // runHostedWorkspaceSnapshotRestoreStep log duration, which is per-attempt;
      // do not collapse these into the helper's elapsed or retry time is lost.
      const timing: HostedRuntimeWorkspaceSnapshotRestoreTimingDetails = {
        encryptedBytes: request.ref.archive.encryptedByteSize,
        plainBytes: request.ref.archive.totalPlainBytes,
      };
      const noteReplaySafeReadAttempt = (attempt: number): void => {
        timing.replaySafeReadMaxAttempt = Math.max(
          timing.replaySafeReadMaxAttempt ?? 0,
          attempt,
        );
      };
      const sizeGuardStartedAt = Date.now();
      await runHostedWorkspaceSnapshotRestoreStep({
        details: restoreLogDetails,
        run: async () => {
          if (request.ref.archive.encryptedByteSize >= HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES) {
            throw new RangeError("Hosted workspace snapshot restore exceeds the single-part size guard.");
          }
          if (request.ref.archive.totalPlainBytes >= HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES) {
            throw new RangeError("Hosted workspace snapshot restore exceeds the total plain size guard.");
          }
        },
        step: "size_guard",
      });
      timing.sizeGuardMs = readHostedRuntimeStepElapsedMs(sizeGuardStartedAt);
      if (await restoreFromRetainedArchive(request, timing)) {
        return timing;
      }

      let dataKey: string;
      let presignedGet: { expiresAtMs: number; getUrl: string };
      if (input.preparedSnapshotRestore && request.usePreparedRestore !== false) {
        const prepared = requireHostedWorkspaceSnapshotPreparedRestoreForRef({
          prepared: input.preparedSnapshotRestore,
          ref: request.ref,
        });
        dataKey = prepared.dataKey;
        presignedGet = {
          expiresAtMs: prepared.expiresAtMs,
          getUrl: prepared.getUrl,
        };
        timing.dataKeyUnwrapMs = 0;
        timing.presignGetMs = 0;
      } else {
        const dataKeyUnwrapStartedAt = Date.now();
        const dataKeyPromise = runHostedWorkspaceSnapshotRestoreReplaySafeReadStep({
          details: restoreLogDetails,
          onAttempt: noteReplaySafeReadAttempt,
          run: async () => await unwrapWorkspaceSnapshotDataKey({
            aad: request.ref.encryption.aad,
            fetchImpl: input.fetchImpl,
            rootKeyId: request.ref.encryption.rootKeyId,
            signal: request.signal ?? null,
            timeoutMs: input.timeoutMs,
            workspaceCheckpointBridge: input.workspaceCheckpointBridge,
            wrappedDataKey: request.ref.encryption.wrappedDataKey,
          }),
          step: "data_key_unwrap",
        }).finally(() => {
          timing.dataKeyUnwrapMs = readHostedRuntimeStepElapsedMs(dataKeyUnwrapStartedAt);
        });

        const presignGetStartedAt = Date.now();
        const presignedGetPromise = runHostedWorkspaceSnapshotRestoreReplaySafeReadStep({
          details: restoreLogDetails,
          onAttempt: noteReplaySafeReadAttempt,
          run: async () => {
            const result = await presignWorkspaceSnapshotGet({
              fetchImpl: input.fetchImpl,
              objectKey: request.ref.objectKey,
              ref: request.ref,
              signal: request.signal ?? null,
              snapshotId: request.ref.snapshotId,
              timeoutMs: input.timeoutMs,
              workspaceCheckpointBridge: input.workspaceCheckpointBridge,
            });
            const expiresAtMs = Date.parse(result.expiresAt);
            if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
              throw new Error("Hosted workspace snapshot direct R2 download URL is expired.");
            }
            return {
              ...result,
              expiresAtMs,
            };
          },
          step: "presign_get",
        }).finally(() => {
          timing.presignGetMs = readHostedRuntimeStepElapsedMs(presignGetStartedAt);
        });

        [dataKey, presignedGet] = await Promise.all([
          dataKeyPromise,
          presignedGetPromise,
        ]);
      }

      const objectFetchStartedAt = Date.now();
      let objectFetchAttempt = 0;
      const archiveTimings = await runHostedWorkspaceSnapshotRestoreReplaySafeReadStep({
        details: restoreLogDetails,
        signal: request.signal,
        onAttempt: noteReplaySafeReadAttempt,
        run: async () => {
          objectFetchAttempt += 1;
          const objectFetchAttemptTiming = {
            objectFetchResponseHeadersMs: 0,
            objectFetchBodyReadMs: 0,
          };
          const objectFetchTimeoutMs =
            Math.max(1, presignedGet.expiresAtMs - Date.now() - 5_000);
          const objectFetchDeadlineMs = Date.now() + objectFetchTimeoutMs;
          const encryptedStream = readHostedWorkspaceSnapshotEncryptedObjectStream({
            attempt: objectFetchAttempt,
            deadlineMs: objectFetchDeadlineMs,
            expectedEncryptedByteSize: request.ref.archive.encryptedByteSize,
            fetchImpl: input.fetchImpl,
            getUrl: presignedGet.getUrl,
            signal: request.signal ?? null,
            timing: objectFetchAttemptTiming,
            timeoutMs: objectFetchTimeoutMs,
          });
          const archiveRestoreTiming =
            await restoreEncryptedWorkspaceSnapshotFromEncryptedStream({
              dataKey,
              durableRoot: request.durableRoot,
              encryptedStream,
              extractPaths: request.extractPaths,
              ref: request.ref,
              signal: request.signal ?? null,
            });
          // Keep the subspans attempt-local: failed replay-safe attempts never
          // leak partial values into the successful restore diagnostics.
          timing.objectFetchResponseHeadersMs =
            objectFetchAttemptTiming.objectFetchResponseHeadersMs;
          timing.objectFetchBodyReadMs = objectFetchAttemptTiming.objectFetchBodyReadMs;
          return archiveRestoreTiming;
        },
        step: "object_fetch",
      });
      timing.objectFetchMs = readHostedRuntimeStepElapsedMs(objectFetchStartedAt);
      timing.decryptMs = archiveTimings.decryptMs;
      timing.archiveExtractMs = archiveTimings.archiveExtractMs;
      timing.durableRootReplaceMs = archiveTimings.durableRootReplaceMs;
      timing.cleanupMs = archiveTimings.cleanupMs;
      timing.extractMs = archiveTimings.extractMs;
      return timing;
    },

    async releaseCommittedSnapshotArchive() {
      await releaseRetainedArchive();
    },

    async retainCommittedSnapshotArchive(archive) {
      const replaced = retainedArchive;
      // The ref fingerprint binds member, snapshot, AAD, digests, and sizes.
      retainedArchive = {
        dataKey: archive.dataKey,
        encryptedFilePath: archive.encryptedFilePath,
        refFingerprint: buildHostedWorkspaceSnapshotV2FingerprintSha256(archive.ref),
        temporaryDirectoryPath: archive.temporaryDirectoryPath,
      };
      if (replaced) {
        await rm(replaced.temporaryDirectoryPath, { force: true, recursive: true })
          .catch(() => undefined);
      }
    },

    async startSnapshotSession({ signal, ...request }) {
      assertHostedWorkspaceSnapshotOperationLive(signal);
      let headers: Headers;
      try {
        headers = await requireHostedRuntimeWriteFenceHeaders(
          input.workspaceCheckpointBridge,
          "Hosted workspace snapshot session start",
        );
      } catch (error) {
        throwHostedWorkspaceSnapshotInterruptionWhenCausedBySignal(error, signal);
        throw annotateHostedWorkspaceSnapshotFailure({
          error,
          phase: "session_start_write_fence_headers",
        });
      }
      headers.set("content-type", "application/json; charset=utf-8");
      assertHostedWorkspaceSnapshotOperationLive(signal);
      const startTimeoutMs = input.timeoutMs;
      const startDeadlineMs = Date.now() + startTimeoutMs;
      const startTimeoutSignal = AbortSignal.timeout(startTimeoutMs);
      const startSignal = combineAbortSignalsWithCleanup(
        signal ?? null,
        startTimeoutSignal,
      );
      let payload: unknown;
      try {
        let response: Response;
        try {
          response = await fetchHostedResponse({
            description: "Hosted workspace snapshot session start",
            fetchImpl: input.fetchImpl,
            init: {
              body: JSON.stringify(request),
              headers,
              method: "POST",
            },
            redactedLogPath: "/workspace-snapshots/start",
            signal: startSignal.signal,
            timeoutMs: startTimeoutMs,
            url: new URL(
              "/workspace-snapshots/start",
              `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.workspaceSnapshotStore}/`,
            ),
          });
          if (!response.ok) {
            await cancelHostedWorkspaceSnapshotResponseBody(response.body);
          }
          assertHostedOk(response, "Hosted workspace snapshot session start");
        } catch (error) {
          const interruption = readHostedWorkspaceSnapshotInterruptionCausedBySignal(
            error,
            startSignal.signal,
          );
          if (
            interruption
            && signal?.aborted
            && Object.is(startSignal.signal.reason, signal.reason)
          ) {
            throw interruption;
          }
          throw annotateHostedWorkspaceSnapshotFailure({
            error: interruption ?? error,
            phase: "session_start_request",
            timeoutMs: startTimeoutMs,
          });
        }

        const responseDecodeTimeoutMs = Math.max(0, startDeadlineMs - Date.now());
        try {
          payload = await readHostedWorkspaceSnapshotResponsePayload({
            deadlineMs: startDeadlineMs,
            description: "Hosted workspace snapshot session start",
            response,
            signal: startSignal.signal,
          });
        } catch (error) {
          const interruption = readHostedWorkspaceSnapshotInterruptionCausedBySignal(
            error,
            startSignal.signal,
          );
          if (
            interruption
            && signal?.aborted
            && Object.is(startSignal.signal.reason, signal.reason)
          ) {
            throw interruption;
          }
          throw annotateHostedWorkspaceSnapshotFailure({
            error: interruption ?? error,
            phase: "session_start_response_decode",
            timeoutMs: responseDecodeTimeoutMs,
          });
        }
      } finally {
        startSignal.dispose();
      }
      assertHostedWorkspaceSnapshotOperationLive(signal);
      let started: HostedRuntimeWorkspaceSnapshotSessionStart;
      try {
        started = parseHostedWorkspaceSnapshotStartPayload(payload, input.boundUserId);
      } catch (error) {
        throw annotateHostedWorkspaceSnapshotFailure({
          error,
          phase: "session_start_payload_validation",
        });
      }
      sessionRuntimeState.set(started.snapshotId, {
        headers: new Headers(headers),
      });
      return started;
    },
  };
  return port;
}

function annotateHostedWorkspaceSnapshotUploadFailure(input: {
  error: unknown;
  phase: HostedWorkspaceSnapshotUploadFailurePhase;
  signal?: AbortSignal | null;
}): unknown {
  // Exact caller interruptions are control flow, including frozen Error reasons.
  if (input.signal?.aborted && input.error === input.signal.reason) {
    return input.error;
  }
  if (input.phase === "upload_presign") {
    throwHostedWorkspaceSnapshotInterruptionWhenCausedBySignal(input.error, input.signal);
  }
  const error = input.error instanceof Error
    ? input.error
    : new Error(typeof input.error === "string" ? input.error : "Hosted workspace snapshot upload failed.", {
        cause: input.error,
      });
  // A phase belongs to its existing owner; do not read accessors or shadow it.
  if ("phase" in error) {
    return error;
  }
  const annotatableError = Object.isExtensible(error)
    ? error
    : Object.assign(new Error(error.message, { cause: error }), { name: error.name });
  return annotateHostedWorkspaceSnapshotFailure({ error: annotatableError, phase: input.phase });
}

function annotateHostedWorkspaceSnapshotFailure(input: {
  error: unknown;
  phase: HostedWorkspaceSnapshotFailurePhase;
  timeoutMs?: number;
}): Error {
  const error = input.error instanceof Error
    ? input.error
    : new Error("Hosted workspace snapshot session start failed.");
  if (Object.isExtensible(error)) {
    if (!Object.hasOwn(error, "phase")) {
      Object.defineProperty(error, "phase", {
        configurable: true,
        enumerable: true,
        value: input.phase,
        writable: false,
      });
    }
    if (input.timeoutMs !== undefined && !Object.hasOwn(error, "timeoutMs")) {
      Object.defineProperty(error, "timeoutMs", {
        configurable: true,
        enumerable: true,
        value: Math.max(0, Math.trunc(input.timeoutMs)),
        writable: false,
      });
    }
    return error;
  }
  return Object.assign(
    new Error("Hosted workspace snapshot session start failed.", { cause: error }),
    {
      phase: input.phase,
      ...(input.timeoutMs === undefined
        ? {}
        : { timeoutMs: Math.max(0, Math.trunc(input.timeoutMs)) }),
    },
  );
}

interface HostedWorkspaceSnapshotR2FailureDiagnostics {
  errorCode: string | null;
  errorMessage: string | null;
  requestId: string | null;
}

function isRetryableHostedWorkspaceSnapshotR2TransportFailure(
  error: unknown,
): boolean {
  const diagnostics = readHostedRuntimeControlPlaneFetchFailureDiagnostics(error);
  if (
    !diagnostics
    || diagnostics.fetchCallerSignalAborted
    || diagnostics.fetchRequestSignalAborted
    || diagnostics.fetchTimeoutSignalAborted
  ) {
    return false;
  }

  return areHostedWorkspaceSnapshotR2NestedCausesRetryable(error)
    && (
      diagnostics.fetchCauseKind === "cloudflare_rpc_destroy"
      || diagnostics.fetchCauseKind === "fetch_failed"
      || diagnostics.fetchCauseKind === "network"
    );
}

const WORKSPACE_SNAPSHOT_R2_RETRYABLE_NESTED_TRANSPORT_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_SOCKET",
]);

function areHostedWorkspaceSnapshotR2NestedCausesRetryable(
  error: unknown,
): boolean {
  const fetchError = readHostedWorkspaceSnapshotErrorCause(error);
  let current = readHostedWorkspaceSnapshotErrorCause(fetchError);
  const seen = new Set<unknown>();
  let depth = 0;

  while (
    current
    && typeof current === "object"
    && !seen.has(current)
    && depth < 8
  ) {
    seen.add(current);
    depth += 1;
    const record = current as Record<string, unknown>;
    const name = current instanceof Error ? current.name : "";
    const message = current instanceof Error
      ? current.message.trim().toLowerCase()
      : "";
    const code = typeof record.code === "string"
      ? record.code.trim().toUpperCase()
      : "";
    const isRemoteTransportCause =
      WORKSPACE_SNAPSHOT_R2_RETRYABLE_NESTED_TRANSPORT_CODES.has(code)
      || message === "the rpc call destroy() was called"
      || message.includes("network")
      || message.includes("socket")
      || message.includes("connection reset")
      || message.includes("connection closed")
      || message.includes("broken pipe");
    if (
      name === "AbortError"
      || name === "TimeoutError"
      || message.includes("abort")
      || message.includes("timed out")
      || message.includes("timeout")
      || !isRemoteTransportCause
    ) {
      return false;
    }
    current = readHostedWorkspaceSnapshotErrorCause(current);
  }

  return true;
}

function readHostedWorkspaceSnapshotErrorCause(error: unknown): unknown {
  return error && typeof error === "object" && "cause" in error
    ? (error as Record<string, unknown>).cause
    : null;
}

function isRetryableHostedWorkspaceSnapshotR2Response(input: {
  diagnostics: HostedWorkspaceSnapshotR2FailureDiagnostics | null;
  status: number;
}): boolean {
  return WORKSPACE_SNAPSHOT_R2_PUT_RETRYABLE_STATUSES.has(input.status)
    || (
      input.diagnostics?.errorCode !== null
      && input.diagnostics?.errorCode !== undefined
      && WORKSPACE_SNAPSHOT_R2_PUT_RETRYABLE_ERROR_CODES.has(
        input.diagnostics.errorCode,
      )
    );
}

async function waitForHostedWorkspaceSnapshotR2PutRetry(input: {
  expiresAtMs: number;
  signal?: AbortSignal | null;
}): Promise<boolean> {
  assertHostedWorkspaceSnapshotOperationLive(input.signal);
  const retryDelayMs = readHostedWorkspaceSnapshotR2PutRetryDelayMs();
  if (
    input.expiresAtMs - Date.now()
    < retryDelayMs + WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MIN_REQUEST_WINDOW_MS
  ) {
    return false;
  }

  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      input.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(input.signal?.reason instanceof Error
        ? input.signal.reason
        : new Error("Hosted workspace snapshot direct upload was interrupted."));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, retryDelayMs);
    if (input.signal?.aborted) {
      onAbort();
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });
  });

  assertHostedWorkspaceSnapshotOperationLive(input.signal);
  return input.expiresAtMs - Date.now()
    >= WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MIN_REQUEST_WINDOW_MS;
}

function readHostedWorkspaceSnapshotR2PutRetryDelayMs(): number {
  return WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MIN_DELAY_MS + Math.floor(
    Math.random() * (
      WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MAX_DELAY_MS
      - WORKSPACE_SNAPSHOT_R2_PUT_RETRY_MIN_DELAY_MS
      + 1
    ),
  );
}

async function readHostedWorkspaceSnapshotR2FailureDiagnostics(input: {
  response: Response;
  signal?: AbortSignal | null;
  timeoutMs: number;
}): Promise<HostedWorkspaceSnapshotR2FailureDiagnostics | null> {
  if (!input.response.body) {
    return null;
  }

  const decoder = new TextDecoder();
  let body = "";
  let bodyBytes = 0;
  try {
    for await (const chunk of readHostedRuntimeResponseBodyChunks({
      body: input.response.body,
      description: "Hosted workspace snapshot direct R2 error",
      signal: input.signal ?? null,
      timeoutMs: input.timeoutMs,
    })) {
      const remainingBytes = WORKSPACE_SNAPSHOT_R2_ERROR_BODY_MAX_BYTES - bodyBytes;
      if (remainingBytes <= 0) {
        break;
      }
      const retained = chunk.byteLength <= remainingBytes
        ? chunk
        : chunk.subarray(0, remainingBytes);
      body += decoder.decode(retained, { stream: true });
      bodyBytes += retained.byteLength;
      if (retained.byteLength !== chunk.byteLength) {
        break;
      }
    }
    body += decoder.decode();
  } catch {
    return null;
  }

  const errorCode = readHostedWorkspaceSnapshotR2XmlField(body, "Code");
  const errorMessage = readHostedWorkspaceSnapshotR2XmlField(body, "Message");
  const requestId = readHostedWorkspaceSnapshotR2XmlField(body, "RequestId");
  return {
    errorCode: errorCode && /^[A-Za-z][A-Za-z0-9]{0,95}$/u.test(errorCode)
      ? errorCode
      : null,
    errorMessage: readHostedWorkspaceSnapshotR2SafeMessage(errorMessage),
    requestId: requestId && /^[A-Za-z0-9_-]{8,128}$/u.test(requestId)
      ? requestId
      : null,
  };
}

function readHostedWorkspaceSnapshotR2XmlField(
  body: string,
  field: "Code" | "Message" | "RequestId",
): string | null {
  const match = new RegExp(`<${field}>([^<]{1,1000})</${field}>`, "iu").exec(body);
  if (!match?.[1]) {
    return null;
  }
  return match[1]
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, "\"")
    .replace(/&apos;/giu, "'")
    .trim();
}

function readHostedWorkspaceSnapshotR2SafeMessage(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const normalized = readHostedRuntimeSafeErrorText(
    new Error(value.replace(/\s+/gu, " ").trim()),
  );
  return normalized?.slice(0, 500) ?? null;
}

function buildHostedWorkspaceSnapshotR2FailureError(input: {
  cause: unknown;
  diagnostics: HostedWorkspaceSnapshotR2FailureDiagnostics | null;
  status: number;
}): Error {
  const detail = [
    `Hosted workspace snapshot direct R2 upload failed with HTTP ${input.status}.`,
    ...(input.diagnostics?.errorCode
      ? [`R2 error code ${input.diagnostics.errorCode}.`]
      : []),
    ...(input.diagnostics?.errorMessage
      ? [`R2 error message: ${input.diagnostics.errorMessage}`]
      : []),
    ...(input.diagnostics?.requestId
      ? [`R2 request ID ${input.diagnostics.requestId}.`]
      : []),
  ].join(" ");
  const error = new Error(detail, { cause: input.cause }) as Error & {
    code?: string;
    status: number;
    statusCode: number;
  };
  error.status = input.status;
  error.statusCode = input.status;
  if (input.diagnostics?.errorCode) {
    error.code = `R2_${input.diagnostics.errorCode}`;
  }
  return error;
}

function parseHostedWorkspaceSnapshotStartPayload(
  value: unknown,
  boundUserId: string,
): HostedRuntimeWorkspaceSnapshotSessionStart {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Hosted workspace snapshot session start response must be an object.");
  }
  const record = value as Record<string, unknown>;
  const encryptionRecord = readRequiredHostedRuntimeObject(
    record.encryption,
    "Hosted workspace snapshot session start encryption",
  );
  const scheme = readRequiredHostedRuntimeString(
    encryptionRecord.scheme,
    "Hosted workspace snapshot scheme",
  );
  if (scheme !== HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME) {
    throw new TypeError("Hosted workspace snapshot scheme is invalid.");
  }
  const limitsRecord = readRequiredHostedRuntimeObject(
    record.limits,
    "Hosted workspace snapshot session start limits",
  );
  const aad = parseHostedWorkspaceSnapshotAad(encryptionRecord.aad);
  const objectKey = readRequiredHostedRuntimeString(record.objectKey, "Hosted workspace snapshot objectKey");
  const snapshotId = readRequiredHostedRuntimeString(record.snapshotId, "Hosted workspace snapshot snapshotId");
  if (aad.objectKey !== objectKey || aad.snapshotId !== snapshotId) {
    throw new TypeError("Hosted workspace snapshot session start response AAD does not match its object binding.");
  }
  if (aad.userId !== boundUserId) {
    throw new TypeError("Hosted workspace snapshot session start response AAD does not match its user binding.");
  }
  return {
    encryption: {
      aad,
      dataKeyBase64: readRequiredHostedRuntimeString(
        encryptionRecord.dataKeyBase64,
        "Hosted workspace snapshot dataKeyBase64",
      ),
      ivBase64: readRequiredHostedRuntimeString(
        encryptionRecord.ivBase64,
        "Hosted workspace snapshot ivBase64",
      ),
      rootKeyId: readRequiredHostedRuntimeString(
        encryptionRecord.rootKeyId,
        "Hosted workspace snapshot rootKeyId",
      ),
      scheme,
      wrappedDataKey: readRequiredHostedRuntimeString(
        encryptionRecord.wrappedDataKey,
        "Hosted workspace snapshot wrappedDataKey",
      ),
    },
    limits: {
      maxSinglePartEncryptedBytes: readRequiredHostedRuntimePositiveInteger(
        limitsRecord.maxSinglePartEncryptedBytes,
        "Hosted workspace snapshot maxSinglePartEncryptedBytes",
      ),
      warnEncryptedBytes: readRequiredHostedRuntimePositiveInteger(
        limitsRecord.warnEncryptedBytes,
        "Hosted workspace snapshot warnEncryptedBytes",
      ),
    },
    objectKey,
    snapshotId,
  };
}

interface SnapshotPresignedPut { expiresAt: string; putUrl: string; managedUploadId?: string }

function isCompletedAmbiguousDirectPut(response: Response, presigned: SnapshotPresignedPut, attempt: number, ambiguous: boolean): boolean {
  return response.status === 412 && presigned.managedUploadId === undefined && attempt > 1 && ambiguous;
}

function parseHostedWorkspaceSnapshotPresignedPutPayload(
  value: unknown,
): SnapshotPresignedPut {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Hosted workspace snapshot presign response must be an object.");
  }
  const record = value as Record<string, unknown>;
  return {
    expiresAt: readRequiredHostedRuntimeString(record.expiresAt, "Hosted workspace snapshot presign expiresAt"),
    putUrl: readRequiredHostedRuntimeString(record.putUrl, "Hosted workspace snapshot presign putUrl"),
    ...(record.managedUploadId === undefined ? {} : { managedUploadId: readRequiredHostedRuntimeString(record.managedUploadId, "Managed snapshot upload ID") }),
  };
}

async function readFileMd5Hex(filePath: string): Promise<string> {
  const hash = createHash("md5");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Uint8Array);
  }
  return hash.digest("hex");
}

async function presignWorkspaceSnapshotPut(input: {
  encryptedByteSize: number;
  encryptedMd5: string;
  encryptedObjectSha256: string;
  fetchImpl: typeof fetch;
  headers?: Headers;
  objectKey: string;
  signal?: AbortSignal | null;
  snapshotId: string;
  timeoutMs: number;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority;
}): Promise<SnapshotPresignedPut> {
  const headers = input.headers
    ?? await requireHostedRuntimeWriteFenceHeaders(
      input.workspaceCheckpointBridge,
      "Hosted workspace snapshot presign PUT",
    );
  const body = {
    supportsManagedUpload: true,
    encryptedByteSize: input.encryptedByteSize,
    encryptedMd5: input.encryptedMd5,
    encryptedObjectSha256: input.encryptedObjectSha256,
    objectKey: input.objectKey,
    snapshotId: input.snapshotId,
  };
  const url = new URL(
    `/workspace-snapshots/${encodeURIComponent(input.snapshotId)}/presign-put`,
    `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.workspaceSnapshotStore}/`,
  );
  // A lost response is replay-safe only for this exact session-bound request:
  // the server revalidates the same write fence and monotonically records its
  // bounded R2 PUT-drain deadline before returning another presign.
  let attempt = 0;
  while (true) {
    attempt += 1;
    assertHostedWorkspaceSnapshotOperationLive(input.signal);
    try {
      const payload = await fetchHostedJson({
        body,
        description: "Hosted workspace snapshot presign PUT",
        exposeResponseBodyInError: false,
        fetchImpl: input.fetchImpl,
        headers,
        redactedLogPath: "/workspace-snapshots/REDACTED/presign-put",
        method: "POST",
        signal: input.signal ?? null,
        timeoutMs: input.timeoutMs,
        url,
      });
      return parseHostedWorkspaceSnapshotPresignedPutPayload(payload);
    } catch (error) {
      throwHostedWorkspaceSnapshotInterruptionWhenCausedBySignal(error, input.signal);
      if (
        input.signal?.aborted
        ||
        attempt >= WORKSPACE_SNAPSHOT_PRESIGN_PUT_MAX_ATTEMPTS
        || !isRetryableHostedRuntimeReplaySafeReadTransportError(error)
      ) {
        throw error;
      }
    }
  }
}

function throwHostedWorkspaceSnapshotInterruptionWhenCausedBySignal(
  error: unknown,
  signal: AbortSignal | null | undefined,
): void {
  const interruption = readHostedWorkspaceSnapshotInterruptionCausedBySignal(
    error,
    signal,
  );
  if (interruption) {
    throw interruption;
  }
}

function readHostedWorkspaceSnapshotInterruptionCausedBySignal(
  error: unknown,
  signal: AbortSignal | null | undefined,
): Error | null {
  if (!signal?.aborted || !isHostedWorkspaceSnapshotAbortFailure(error, signal.reason)) {
    return null;
  }
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Hosted workspace snapshot direct upload was interrupted.");
}

function assertHostedWorkspaceSnapshotOperationLive(
  signal: AbortSignal | null | undefined,
): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("Hosted workspace snapshot direct upload was interrupted.");
}

async function presignWorkspaceSnapshotGet(input: {
  fetchImpl: typeof fetch;
  objectKey: string;
  ref: HostedWorkspaceSnapshotV2Ref;
  signal?: AbortSignal | null;
  snapshotId: string;
  timeoutMs: number;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority;
}): Promise<{ expiresAt: string; getUrl: string }> {
  const headers = await requireHostedRuntimeWriteFenceHeaders(
    input.workspaceCheckpointBridge,
    "Hosted workspace snapshot presign download",
  );
  const payload = await fetchHostedJson({
    body: {
      objectKey: input.objectKey,
      ref: input.ref,
      snapshotId: input.snapshotId,
    },
    description: "Hosted workspace snapshot presign download",
    exposeResponseBodyInError: false,
    fetchImpl: input.fetchImpl,
    headers,
    redactedLogPath: "/workspace-snapshots/REDACTED/presign-get",
    method: "POST",
    signal: input.signal ?? null,
    timeoutMs: input.timeoutMs,
    url: new URL(
      `/workspace-snapshots/${encodeURIComponent(input.snapshotId)}/presign-get`,
      `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.workspaceSnapshotStore}/`,
    ),
  });
  return parseHostedWorkspaceSnapshotPresignedGetPayload(payload);
}

function parseHostedWorkspaceSnapshotPresignedGetPayload(
  value: unknown,
): { expiresAt: string; getUrl: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Hosted workspace snapshot presign response must be an object.");
  }
  const record = value as Record<string, unknown>;
  return {
    expiresAt: readRequiredHostedRuntimeString(record.expiresAt, "Hosted workspace snapshot presign expiresAt"),
    getUrl: readRequiredHostedRuntimeString(record.getUrl, "Hosted workspace snapshot presign getUrl"),
  };
}

async function unwrapWorkspaceSnapshotDataKey(input: {
  aad: HostedWorkspaceSnapshotV2Aad;
  fetchImpl: typeof fetch;
  rootKeyId: string;
  signal?: AbortSignal | null;
  timeoutMs: number;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority;
  wrappedDataKey: string;
}): Promise<string> {
  const headers = await requireHostedRuntimeWriteFenceHeaders(
    input.workspaceCheckpointBridge,
    "Hosted workspace snapshot data key unwrap",
  );
  const payload = await fetchHostedJson({
    body: {
      aad: input.aad,
      rootKeyId: input.rootKeyId,
      wrappedDataKey: input.wrappedDataKey,
    },
    description: "Hosted workspace snapshot data key unwrap",
    exposeResponseBodyInError: false,
    fetchImpl: input.fetchImpl,
    headers,
    redactedLogPath: "/workspace-snapshots/REDACTED/data-key/unwrap",
    method: "POST",
    signal: input.signal ?? null,
    timeoutMs: input.timeoutMs,
    url: new URL(
      `/workspace-snapshots/${encodeURIComponent(input.aad.snapshotId)}/data-key/unwrap`,
      `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.workspaceSnapshotStore}/`,
    ),
  });

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Hosted workspace snapshot data key unwrap response must be an object.");
  }
  const dataKey = (payload as Record<string, unknown>).dataKey;
  if (typeof dataKey !== "string" || dataKey.length === 0) {
    throw new TypeError("Hosted workspace snapshot data key unwrap response dataKey is required.");
  }
  const decoded = decodeHostedWorkspaceSnapshotV2DataKey(dataKey);
  decoded.fill(0);
  return dataKey;
}

async function* readHostedWorkspaceSnapshotEncryptedObjectStream(input: {
  attempt: number;
  deadlineMs: number;
  expectedEncryptedByteSize: number;
  fetchImpl: typeof fetch;
  getUrl: string;
  signal?: AbortSignal | null;
  timing: {
    objectFetchResponseHeadersMs: number;
    objectFetchBodyReadMs: number;
  };
  timeoutMs: number;
}): AsyncIterable<Uint8Array> {
  const responseHeadersStartedAt = Date.now();
  const response = await observeHostedWorkspaceSnapshotFetch(() => fetchHostedResponse({
    description: "Hosted workspace snapshot fetch",
    fetchImpl: input.fetchImpl,
    init: {
      method: "GET",
    },
    redactedLogPath: "/workspace-snapshot-object",
    redactedResponseOrigin: "workspace_snapshot_object",
    signal: input.signal ?? null,
    timeoutMs: input.timeoutMs,
    url: new URL(input.getUrl),
  }), { attempt: input.attempt, timeoutMs: input.timeoutMs });
  input.timing.objectFetchResponseHeadersMs =
    readHostedRuntimeStepElapsedMs(responseHeadersStartedAt);
  if (response.status === 404) {
    await cancelHostedWorkspaceSnapshotResponseBody(response.body);
    throw new Error("Hosted workspace snapshot encrypted object is unavailable.");
  }
  if (!response.ok) {
    await cancelHostedWorkspaceSnapshotResponseBody(response.body);
  }
  assertHostedOk(response, "Hosted workspace snapshot fetch");
  if (!response.body) {
    throw new Error("Hosted workspace snapshot fetch response body is unavailable.");
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && contentLength !== String(input.expectedEncryptedByteSize)) {
    await cancelHostedWorkspaceSnapshotResponseBody(response.body);
    throw new Error("Hosted workspace snapshot fetch content-length does not match its ref.");
  }
  const bodyReadStartedAt = Date.now();
  let byteCount = 0;
  const readTiming = { readWaitMs: 0, maxReadWaitMs: 0 };
  let complete = false;
  try {
    for await (const next of readHostedRuntimeResponseBodyChunks({
      body: response.body,
      description: "Hosted workspace snapshot fetch",
      signal: input.signal ?? null,
      timeoutMs: Math.max(1, input.deadlineMs - Date.now()),
      readTimeoutMs: WORKSPACE_SNAPSHOT_READ_IDLE_TIMEOUT_MS,
      timing: readTiming,
    })) {
      byteCount += next.byteLength;
      if (byteCount > input.expectedEncryptedByteSize) {
        throw new Error("Hosted workspace snapshot fetch exceeded its ref byte count.");
      }
      yield next;
    }
    if (byteCount !== input.expectedEncryptedByteSize) {
      throw new Error("Hosted workspace snapshot fetch byte count does not match its ref.");
    }
    complete = true;
    input.timing.objectFetchBodyReadMs = readHostedRuntimeStepElapsedMs(bodyReadStartedAt);
  } finally {
    const durationMs = readHostedRuntimeStepElapsedMs(bodyReadStartedAt);
    emitHostedExecutionStructuredLog({
      component: "hosted.runtime.workspace-snapshot",
      details: {
        workspaceSnapshotRestoreAttempt: input.attempt,
        workspaceSnapshotRestoreStep: "object_fetch",
        ...readHostedWorkspaceSnapshotResponseIds(response.headers),
        bytesRead: byteCount,
        complete,
        durationMs,
        readWaitMs: readTiming.readWaitMs,
        maxReadWaitMs: readTiming.maxReadWaitMs,
        consumerElapsedMs: Math.max(0, durationMs - readTiming.readWaitMs),
        readIdleTimeoutMs: WORKSPACE_SNAPSHOT_READ_IDLE_TIMEOUT_MS,
      },
      message: "Hosted workspace snapshot body read settled.",
      phase: "runtime.starting",
      userId: null,
    });
  }
}

async function cancelHostedWorkspaceSnapshotResponseBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  try {
    await body?.cancel();
  } catch {
    // Best-effort cleanup only; preserve the original restore failure.
  }
}

async function readHostedWorkspaceSnapshotResponsePayload(input: {
  deadlineMs: number;
  description: string;
  response: Response;
  signal?: AbortSignal | null;
}): Promise<unknown> {
  if (!input.response.body) {
    return null;
  }

  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of readHostedRuntimeResponseBodyChunks({
    body: input.response.body,
    description: input.description,
    signal: input.signal ?? null,
    timeoutMs: Math.max(0, input.deadlineMs - Date.now()),
  })) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  if (!text.trim()) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${input.description} returned invalid JSON.`, {
      cause: error,
    });
  }
}

function parseHostedWorkspaceSnapshotCompletePayload(
  value: unknown,
): {
  checkpoint: HostedWorkspaceCheckpointResponse;
  snapshotRef: HostedWorkspaceSnapshotV2Ref;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Hosted workspace snapshot complete response must be an object.");
  }
  const record = value as Record<string, unknown>;
  return {
    checkpoint: parseHostedWorkspaceCheckpointResponse(record.checkpoint),
    snapshotRef: parseHostedWorkspaceSnapshotV2Ref(
      record.snapshotRef,
      "Hosted workspace snapshot complete response snapshotRef",
    ),
  };
}

function parseHostedWorkspaceSnapshotAad(value: unknown): HostedWorkspaceSnapshotV2Aad {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Hosted workspace snapshot AAD must be an object.");
  }
  const record = value as Record<string, unknown>;
  const purpose = readRequiredHostedRuntimeString(
    record.purpose,
    "Hosted workspace snapshot AAD purpose",
  );
  const schema = readRequiredHostedRuntimeString(
    record.schema,
    "Hosted workspace snapshot AAD schema",
  );
  if (purpose !== HOSTED_WORKSPACE_SNAPSHOT_V2_AAD_PURPOSE) {
    throw new TypeError("Hosted workspace snapshot AAD purpose is invalid.");
  }
  if (schema !== HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA) {
    throw new TypeError("Hosted workspace snapshot AAD schema is invalid.");
  }
  return {
    objectKey: readRequiredHostedRuntimeString(record.objectKey, "Hosted workspace snapshot AAD objectKey"),
    purpose,
    schema,
    snapshotId: readRequiredHostedRuntimeString(record.snapshotId, "Hosted workspace snapshot AAD snapshotId"),
    userId: readRequiredHostedRuntimeString(record.userId, "Hosted workspace snapshot AAD userId"),
  };
}

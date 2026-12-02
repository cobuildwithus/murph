import type { R2BucketLike, RuntimeMultipartUpload } from "./bundle-store.ts";
import type { R2PutOptionsLike, R2PutValueLike } from "./crypto.ts";

export type CloudflareR2TransientServiceCode = 10001 | 10043;
export type CloudflareR2TransientOperationPrefix =
  | "put"
  | "createMultipartUpload"
  | "uploadPart"
  | "completeMultipartUpload"
  | "delete";

export const CLOUDFLARE_R2_TRANSIENT_RETRY_DELAY_MS = 100;

export function readCloudflareR2TransientServiceCode(
  error: unknown,
  operationPrefix?: CloudflareR2TransientOperationPrefix,
): CloudflareR2TransientServiceCode | null {
  // Workers R2 binding errors end with a numeric code. Do not infer retryability
  // from arbitrary prose, HTTP status, nested causes, or generic fetch/TypeError.
  if (!(error instanceof Error) || error.name !== "Error") {
    return null;
  }
  if (operationPrefix && !error.message.startsWith(`${operationPrefix}: `)) {
    return null;
  }
  if (!operationPrefix && !/^(put|createMultipartUpload|uploadPart|completeMultipartUpload|delete): /u.test(error.message)) {
    return null;
  }
  const match = /\((10001|10043)\)$/u.exec(error.message);
  return match ? (match[1] === "10001" ? 10001 : 10043) : null;
}

export function waitForCloudflareR2TransientRetryDelay(
  delayMs = CLOUDFLARE_R2_TRANSIENT_RETRY_DELAY_MS,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isReplayableR2PutValue(value: R2PutValueLike): boolean {
  return typeof ReadableStream === "undefined" || !(value instanceof ReadableStream);
}

export async function retryCloudflareR2TransientOperation<T>(input: {
  operationPrefix: CloudflareR2TransientOperationPrefix;
  run: () => Promise<T>;
  allowRetry?: boolean;
  delayMs?: number;
  signal?: AbortSignal;
}): Promise<T> {
  input.signal?.throwIfAborted();
  try {
    return await input.run();
  } catch (error) {
    if (
      input.allowRetry === false
      || readCloudflareR2TransientServiceCode(error, input.operationPrefix) === null
    ) {
      throw error;
    }
    input.signal?.throwIfAborted();
    await waitForCloudflareR2TransientRetryDelay(input.delayMs, input.signal);
    input.signal?.throwIfAborted();
    return await input.run();
  }
}

/** Commit the exact upload ID before any encrypted bytes. Recovery may abort
 * that ID from another Worker after a lost response or activation eviction. */
export async function writeRecoverableRuntimeObject(input: {
  bucket: R2BucketLike; objectKey: string; value: R2PutValueLike; options?: R2PutOptionsLike;
  admit: (uploadId: string) => Promise<boolean>; release: () => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<void> {
  if (!input.bucket.createMultipartUpload || !input.bucket.resumeMultipartUpload) throw new Error("Recoverable runtime uploads are not configured.");
  const upload = await retryCloudflareR2TransientOperation({
    operationPrefix: "createMultipartUpload",
    run: () => input.bucket.createMultipartUpload!(input.objectKey, input.options),
    signal: input.signal,
  });
  try {
    if (!await input.admit(upload.uploadId)) throw new Error("Runtime upload admission was rejected.");
    const part = await retryCloudflareR2TransientOperation({
      allowRetry: isReplayableR2PutValue(input.value),
      operationPrefix: "uploadPart",
      run: () => upload.uploadPart(1, input.value),
      signal: input.signal,
    });
    await retryCloudflareR2TransientOperation({
      operationPrefix: "completeMultipartUpload",
      run: () => upload.complete([part]),
      signal: input.signal,
    });
    await input.release();
  } catch (error) {
    // Neither an unknown abort nor elapsed time proves that a write stopped.
    try { await abortRuntimeMultipartUpload(upload); await input.release(); } catch { /* durable recovery retains the obligation */ }
    throw error;
  }
}
export async function abortRuntimeMultipartUpload(upload: Pick<RuntimeMultipartUpload, "abort">): Promise<void> {
  try { await upload.abort(); }
  catch (error) {
    // Official Workers API NoSuchUpload code, not a generic HTTP 404.
    if (!(error instanceof Error) || !/\(10024\)$/u.test(error.message)) throw error;
  }
}

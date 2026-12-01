import { buildHostedExecutionSafeErrorDiagnostics, emitHostedExecutionStructuredLog } from "@murphai/hosted-execution";
import { createHostedRunnerSecretsReader, type R2BucketLike } from "../bundle-store.ts";
import type { HostedExecutionEnvironment } from "../env.ts";
import { readHostedRunnerAllowedSecretKeys } from "../hosted-env-policy.ts";
import {
  requireHostedUserCryptoContextFromEnvironment,
  requireHostedUserCryptoContextFromResponse,
  type HostedUserCryptoContext,
} from "../hosted-crypto/runtime-user-crypto-context.ts";
import { decodeHostedRunnerSecretsPayload } from "../runner-secrets.ts";

export interface RunnerUserStores {
  crypto: HostedUserCryptoContext;
  readRunnerSecrets(): Promise<Record<string, string>>;
  userId: string;
}

/** Load one invocation's member inputs. The crypto owner controls key lifetime. */
export async function loadRunnerStores(input: {
  bucket: R2BucketLike;
  env: HostedExecutionEnvironment;
  runtimeCryptoContext?: unknown;
  userId: string;
  webControlTimeoutMs?: number;
}): Promise<RunnerUserStores> {
  const environment = input.webControlTimeoutMs === undefined
    ? input.env
    : { ...input.env, webControlTimeoutMs: input.webControlTimeoutMs };
  const crypto = input.runtimeCryptoContext !== undefined
    ? await requireHostedUserCryptoContextFromResponse({
        context: input.runtimeCryptoContext,
        domain: "runtime",
        environment,
        userId: input.userId,
      }).catch((error: unknown) => {
        emitHostedExecutionStructuredLog({
          component: "worker",
          details: buildHostedExecutionSafeErrorDiagnostics(error),
          level: "warn",
          message: "Bundled runtime crypto context verification failed; falling back to Web.",
          phase: "runtime.starting",
          userId: input.userId,
        });
        return requireHostedUserCryptoContextFromEnvironment({
          bucket: input.bucket,
          domain: "runtime",
          environment,
          reason: "runner-store-refresh",
          userId: input.userId,
        });
      })
    : await requireHostedUserCryptoContextFromEnvironment({
        bucket: input.bucket,
        domain: "runtime",
        environment,
        reason: "runner-store-refresh",
        userId: input.userId,
      });
  const allowedSecrets = {
    HOSTED_EXECUTION_ALLOWED_RUNNER_SECRET_KEYS: input.env.allowedRunnerSecretKeys ?? undefined,
  };
  return {
    crypto,
    userId: input.userId,
    async readRunnerSecrets() {
      if (readHostedRunnerAllowedSecretKeys(allowedSecrets).size === 0) {
        return {};
      }
      const reader = createHostedRunnerSecretsReader({
        bucket: input.bucket,
        key: crypto.rootKey,
        keyId: crypto.rootKeyId,
        keysById: crypto.keysById,
        resolveKeyById: crypto.resolveKeyById,
      });
      return decodeHostedRunnerSecretsPayload(await reader.readRunnerSecrets(input.userId), allowedSecrets);
    },
  };
}

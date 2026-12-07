import { runWithHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";

/** Machine callbacks own their preparation and retry scopes. Public routes share
 * one scope across bearer authentication and the rest of the handler. */
export function withPublicApiCryptoScope<TArgs extends unknown[]>(handler: (...args: TArgs) => Promise<Response>) {
  return (...args: TArgs) => {
    const request = args[0];
    const path = request instanceof Request ? new URL(request.url).pathname : "";
    return path.startsWith("/api/") && !path.startsWith("/api/internal/")
      ? runWithHostedDomainRootUnwrapCache(() => handler(...args))
      : handler(...args);
  };
}

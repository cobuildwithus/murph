const cloudflareWorkerFetch: typeof fetch = (request, init) =>
  globalThis.fetch(request, init);

export function normalizeCloudflareWorkerFetch(fetchImpl?: typeof fetch): typeof fetch {
  // Workerd's global fetch is receiver-sensitive; injected test/custom fetches
  // should keep their original call shape.
  return fetchImpl === undefined || fetchImpl === globalThis.fetch
    ? cloudflareWorkerFetch
    : fetchImpl;
}

export async function fetchCloudflareProvider(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  const request = new Request(input, { ...init, redirect: "manual" });
  const response = await normalizeCloudflareWorkerFetch(fetchImpl)(request);
  // Returning Location would let the caller replay the member's request body.
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel().catch(() => undefined);
    return new Response("Provider redirect refused.", { status: 502 });
  }
  return response;
}

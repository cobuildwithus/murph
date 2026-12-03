import { invalidGameRequest } from "../game/http/errors";

export function healthImageVariant(request: Request) {
  const variant = new URL(request.url).searchParams.get("variant") ?? "photo";
  if (variant !== "avatar" && variant !== "photo") throw invalidGameRequest("Choose a photo or avatar rendition.");
  return variant;
}

/** A signed link is a five-minute bearer capability: never stored by a cache. */
export function healthImageResponse(image: Uint8Array | { url: string; expiresAt: string }) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!(image instanceof Uint8Array)) return Response.json(image, { headers: { ...headers, "Referrer-Policy": "no-referrer" } });
  try {
    return new Response(new Uint8Array(image), { headers: { ...headers, "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff" } });
  } finally {
    image.fill(0);
  }
}

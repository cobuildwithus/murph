import * as z from "@murphai/contracts/zod-runtime";
import { gameNotFound } from "../game/http/errors";
import { assertHealthYouEnabled } from "../health-wins/flag";
import { withHealthRoute } from "../health-wins/http";
import { readPrivateYou } from "./read";
import { YouReadTiming, type ReadKind } from "./read-timing";

const markerKey = z.string().regex(/^[a-z0-9-]{1,96}$/);
type Context = { params: Promise<{ key?: string }> };

export function privateYouRoute(kind: "marker"): (request: Request, context: Context) => Promise<Response>;
export function privateYouRoute(kind: Exclude<ReadKind, "marker">): (request: Request) => Promise<Response>;
export function privateYouRoute(kind: ReadKind) {
  const route = withHealthRoute(async (request, auth, timing: YouReadTiming, start: number, context?: Context) => {
    timing.phaseMs.auth = Math.round(performance.now() - start);
    assertHealthYouEnabled(auth.member.id);
    let key: string | undefined;
    if (kind === "marker") {
      const parsed = markerKey.safeParse((await context?.params)?.key);
      if (!parsed.success) throw gameNotFound();
      key = parsed.data;
    }
    return Response.json(await readPrivateYou(auth, kind, request.signal, key, request.headers, timing));
  });
  return async (request: Request, context?: Context) => {
    const start = performance.now();
    const timing = new YouReadTiming();
    const response = await route(request, timing, start, context);
    timing.phaseMs.auth ??= Math.round(performance.now() - start);
    timing.log({ kind, mode: "request", cache: timing.cache, status: response.status });
    return response;
  };
}

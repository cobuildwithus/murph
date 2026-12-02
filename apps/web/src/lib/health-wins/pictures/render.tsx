import { readFile } from "node:fs/promises";
import { ImageResponse } from "next/og";
import { dmSans400FontPath, dmSans600FontPath, fraunces400FontPath, fraunces600FontPath } from "@/app/font-files";
import { gameNotFound } from "../../game/http/errors";
import { cardPictureRenderer } from "./index";
import type { PictureSpec } from "./registry";

export async function renderCardPicture(spec: PictureSpec, signal?: AbortSignal): Promise<ArrayBuffer> {
  const render = cardPictureRenderer(spec.chart.type);
  if (!render) throw gameNotFound();
  signal?.throwIfAborted();
  const { element, width, height } = render(spec);
  const fonts = await Promise.all(([
    ["Fraunces", 400, fraunces400FontPath], ["Fraunces", 600, fraunces600FontPath],
    ["DM Sans", 400, dmSans400FontPath], ["DM Sans", 600, dmSans600FontPath],
  ] as const).map(async ([name, weight, path]) => ({
    name, weight, data: await readFile(path, { signal }),
  })));
  const png = await new ImageResponse(element, { width, height, fonts }).arrayBuffer();
  signal?.throwIfAborted();
  return png;
}

export function cardPictureResponse(png: ArrayBuffer) {
  return new Response(png, { headers: {
    "Content-Type": "image/png", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}

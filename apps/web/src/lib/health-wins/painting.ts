import "server-only";
import sharp from "sharp";
import { satelliteImage } from "../game/progress/mapbox";
import { ArtError, spendImageAttempt } from "../game/progress/place-art";
import { repaint } from "../game/progress/place-art-make";
import { decodePolyline, mercatorY } from "../game/progress/route-geometry";
import { stagePrivateImage } from "../private-images";
import { cleanPaintingReservations, discardPaintingReservation, publishPainting, reservePainting } from "./media";
import { getPrisma } from "../prisma";
import { findVisibleHealthPost } from "./audience";
import { postedRouteMap } from "./card-options";
import { openHealthPostCards } from "./crypto";
import type { RouteFrame } from "./engine/route-frame";
import { healthRecordCapability } from "./flag";

/**
 * A run post's painting: the satellite picture of the card's frame with the
 * shared paths drawn on it in orange, repainted by the image model, which
 * keeps the route as part of the picture. Nothing is drawn over it later.
 */
export interface RoutePainting { paths: readonly string[]; frame: RouteFrame }

const WIDTH = 1536, HEIGHT = 1024;
// Plenty for the app's cards (354 points across at 3x) at about 250 KB.
const STORED = { width: 1200, height: 800, quality: 82 };
const DAILY_POSTS = 5;
// Inside the posting route's 300 s.
const DEADLINE_MS = 270_000;

// Describe the look; never name an artist or studio.
const PROMPT = [
  "Repaint this satellite photo as a hand-painted background from a classic Japanese animated film: lush gouache and watercolour,",
  "soft rounded tree canopies in many greens, warm late-afternoon sunlight from the upper left, gentle blue-violet shadows,",
  "and a few small soft white clouds.",
  "Keep the place exactly as it is in the photo, seen straight down from above, at the same scale and position: every street,",
  "path, river, shoreline, field and building stays where it is, painted simply, with streets as quiet pale lanes and rooftops",
  "as small warm shapes. Keep the land's real relief: flat ground stays flat and hills stay hills.",
  "The thick orange lines are the route someone ran, walked or rode. Keep every orange stroke exactly where it is, with exactly",
  "the same shape, ends and corners, each painted as a bold, smooth cream-white line with a thin dark outline, clearly on top",
  "of the scene. Never join separate strokes or fill the gaps between them.",
  "No text, labels, numbers, pins, arrows, compass, border, frame or watermark.",
].join(" ");

/** The satellite picture of the frame with each path on it, on the web map's projection. */
export async function routePicture({ paths, frame }: RoutePainting, signal: AbortSignal): Promise<Buffer> {
  const photo = await satelliteImage([frame.west, frame.south, frame.east, frame.north], WIDTH, HEIGHT, signal, "center");
  const top = mercatorY(frame.north), height = top - mercatorY(frame.south), width = frame.east - frame.west;
  // One subpath per path, so a gap the phone left stays a gap.
  const line = paths.map(path => decodePolyline(path).map(([longitude, latitude], index) => {
    // A frame across the date line runs east past 180.
    const east = longitude < frame.west ? longitude + 360 : longitude;
    const x = (east - frame.west) / width * WIDTH, y = (top - mercatorY(latitude)) / height * HEIGHT;
    return `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(" ")).join(" ");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"><path d="${line}" fill="none"`
    + ` stroke="#FF6A00" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return sharp(photo, { limitInputPixels: 40_000_000 }).resize(WIDTH, HEIGHT, { fit: "fill" })
    .composite([{ input: Buffer.from(svg) }]).png().toBuffer();
}

/** One repainting of the route picture, as the JPEG the app shows. */
export async function paintPicture(picture: Buffer, signal: AbortSignal): Promise<Buffer> {
  const painted = await repaint(picture, PROMPT, "1536x1024", signal);
  return sharp(painted, { limitInputPixels: 40_000_000 }).resize(STORED.width, STORED.height, { fit: "fill" })
    .jpeg({ quality: STORED.quality, mozjpeg: true }).toBuffer();
}

/** The member's recorded posts on this post's UTC day, up to and including it, deleted ones too. */
async function recordedPostsSoFar(memberId: string, postId: string) {
  const db = getPrisma();
  const post = await db.healthPost.findUnique({ where: { id: postId }, select: { createdAt: true } });
  if (!post) return Infinity;
  const day = new Date(post.createdAt.toISOString().slice(0, 10));
  return db.healthPost.count({ where: {
    authorMemberId: memberId, createdAt: { gte: day, lte: post.createdAt }, activity: { isNot: null },
  } });
}

/**
 * Paints a new run post once, after it commits, if it is one of the
 * member's first five recorded posts that UTC day: two image attempts at
 * most, each from the day's shared image allowance. A refusal or the
 * deadline ends it. Before each provider call and before storing, the post
 * must still be visible to its author (consent included), the author still
 * able to record routes, and the route card still on the post. Anything that
 * fails leaves the app's own map, which is always the fallback.
 */
export async function paintRunPost(memberId: string, postId: string, route: RoutePainting): Promise<void> {
  const db = getPrisma();
  // The insert committed the route card at version 1.
  let version = 1;
  const current = async () => {
    if (process.env.MURPH_HEALTH_PAINTED_RUNS !== "true" || !healthRecordCapability(memberId)?.route) return false;
    const post = await findVisibleHealthPost(db, memberId, postId);
    if (post?.authorMemberId !== memberId) return false;
    if (post.version === version) return true;
    // Caption edits and removing other cards leave the route card in place. Cards are never added.
    const row = await db.healthPost.findFirst({ where: { id: postId, version: post.version, deletedAt: null }, select: { cardsEncrypted: true } });
    if (!row || !postedRouteMap(await openHealthPostCards(memberId, postId, row.cardsEncrypted))) return false;
    version = post.version;
    return true;
  };
  await cleanPaintingReservations(memberId, postId);
  if (!await current() || await recordedPostsSoFar(memberId, postId) > DAILY_POSTS) return;
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const picture = await routePicture(route, signal);
  let painting: Buffer | undefined;
  for (let attempt = 1; !painting; attempt++) {
    if (!await current() || !await spendImageAttempt()) return;
    try {
      painting = await paintPicture(picture, signal);
    } catch (error) {
      // A refusal is an answer, not a fault: the app keeps its own map.
      if (error instanceof ArtError && error.code === "refused") return;
      if (attempt === 2 || signal.aborted) throw error;
    }
  }
  if (!await current()) return;
  const slot = await reservePainting(memberId, postId, version, null);
  if (!slot) return;
  let published = false;
  try {
    await stagePrivateImage(memberId, slot.imageKey, painting);
    for (let tries = 0; tries < 3 && await current(); tries++) {
      published = await publishPainting(slot, version, null);
      if (published) return;
    }
  } finally {
    painting.fill(0);
    if (!published) await discardPaintingReservation(slot);
  }
}

/**
 * A member's newest live recorded posts that still carry their map and have
 * no painting, at most `limit`: posts made before paintings were per post,
 * or whose painting failed. Each paints exactly as a new post would.
 */
export async function unpaintedRunPosts(memberId: string, limit = DAILY_POSTS) {
  const posts = await getPrisma().healthPost.findMany({
    where: { authorMemberId: memberId, deletedAt: null, paintingEncrypted: null, attachments: { none: { kind: "painting", status: "published" } }, activity: { isNot: null } },
    select: { id: true, cardsEncrypted: true }, orderBy: { createdAt: "desc" }, take: limit,
  });
  const runs: Array<{ postId: string; route: RoutePainting }> = [];
  for (const post of posts) {
    const map = postedRouteMap(await openHealthPostCards(memberId, post.id, post.cardsEncrypted));
    if (map) runs.push({ postId: post.id, route: { paths: map.paths, frame: map.frame } });
  }
  return runs;
}

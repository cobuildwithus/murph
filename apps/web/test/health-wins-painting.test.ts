import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ satellite: vi.fn(), repaint: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../src/lib/game/progress/mapbox", () => ({ satelliteImage: mocks.satellite }));
vi.mock("../src/lib/game/progress/place-art-make", () => ({ repaint: mocks.repaint }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({}) }));
import { encodePolyline, type Coordinate } from "../src/lib/game/progress/route-geometry";
import { routeFrame } from "../src/lib/health-wins/engine/route-frame";
import { paintPicture, routePicture } from "../src/lib/health-wins/painting";

const signal = new AbortController().signal;
const blank = () => sharp({ create: { width: 768, height: 512, channels: 3, background: "#203020" } }).png().toBuffer();

/** Whether the picture is route orange at a point of the 1536 by 1024 canvas. */
async function orangeAt(picture: Buffer, points: Array<[number, number]>) {
  const { data, info } = await sharp(picture).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return points.map(([x, y]) => {
    const at = (Math.round(y) * info.width + Math.round(x)) * 3;
    return data[at]! > 200 && data[at + 1]! > 80 && data[at + 1]! < 140 && data[at + 2]! < 60;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.satellite.mockImplementation(blank);
});

describe("run paintings", () => {
  it("draws each path as its own stroke on the satellite picture of the card's frame", async () => {
    // Two pieces on one street, with a private stretch between them.
    const pieces: Coordinate[][] = [[[-122.42, 37.77], [-122.41, 37.77]], [[-122.4, 37.77], [-122.39, 37.77]]];
    const paths = pieces.map(encodePolyline);
    const frame = routeFrame(paths);
    const picture = await routePicture({ paths, frame }, signal);
    expect(mocks.satellite).toHaveBeenCalledExactlyOnceWith([frame.west, frame.south, frame.east, frame.north], 1536, 1024, signal, "center");
    expect(await sharp(picture).metadata()).toMatchObject({ width: 1536, height: 1024, format: "png" });
    const x = (longitude: number) => (longitude - frame.west) / (frame.east - frame.west) * 1536;
    // The route sits at the frame's middle height; the gap between the pieces stays unpainted.
    expect(await orangeAt(picture, [[x(-122.415), 512], [x(-122.395), 512], [x(-122.405), 512]])).toEqual([true, true, false]);
  });

  it("keeps a route across the date line in one continuous stretch", async () => {
    const paths = [encodePolyline([[179.995, -17.7], [-179.995, -17.7]])];
    const frame = routeFrame(paths);
    const picture = await routePicture({ paths, frame }, signal);
    // The middle of the stroke is on the date line, at the middle of the frame.
    const middle = (180 - frame.west) / (frame.east - frame.west) * 1536;
    expect(await orangeAt(picture, [[middle, 512], [100, 512]])).toEqual([true, false]);
  });

  it("asks for one high quality repainting that keeps the strokes apart, and stages a metadata-free JPEG", async () => {
    mocks.repaint.mockResolvedValue(await sharp({ create: { width: 1536, height: 1024, channels: 3, background: "#406040" } }).png().toBuffer());
    const painting = await paintPicture(Buffer.from("route picture"), signal);
    const [picture, prompt, size] = mocks.repaint.mock.calls[0]!;
    expect([picture.toString(), size]).toEqual(["route picture", "1536x1024"]);
    expect(prompt).toMatch(/Never join separate strokes/u);
    expect(prompt).not.toMatch(/ghibli|miyazaki|studio/iu);
    expect(await sharp(painting).metadata()).toMatchObject({ width: 1200, height: 800, format: "jpeg" });
    expect((await sharp(painting).metadata()).exif).toBeUndefined();
  });
});

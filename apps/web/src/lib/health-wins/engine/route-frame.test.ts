import { describe, expect, it } from "vitest";
import { encodePolyline, mercatorY, type Coordinate } from "../../game/progress/route-geometry";
import { ROUTE_FRAME_ASPECT, routeBounds, routeFrame } from "./route-frame";

const radians = (degrees: number) => degrees * Math.PI / 180;
/** Width over height on the web map's projection, as the card and its painting are drawn. */
const aspect = (frame: ReturnType<typeof routeFrame>) =>
  radians(frame.east - frame.west) / (mercatorY(frame.north) - mercatorY(frame.south));
const frameOf = (...paths: Coordinate[][]) => routeFrame(paths.map(encodePolyline));

describe("route frames", () => {
  it("centers a wide route at 3:2 with the route across 60% of the width", () => {
    const frame = frameOf([[-122.45, 37.77], [-122.4, 37.775], [-122.35, 37.78]]);
    expect(aspect(frame)).toBeCloseTo(ROUTE_FRAME_ASPECT, 9);
    expect(0.1 / (frame.east - frame.west)).toBeCloseTo(0.6, 9);
    expect((frame.west + frame.east) / 2).toBeCloseTo(-122.4, 9);
    expect(frame.south).toBeLessThan(37.77);
    expect(frame.north).toBeGreaterThan(37.78);
  });

  it("lets a tall route bind the height, and joins separate paths in one frame", () => {
    const frame = frameOf([[-0.12, 51.5], [-0.12, 51.52]], [[-0.119, 51.53], [-0.118, 51.54]]);
    expect(aspect(frame)).toBeCloseTo(ROUTE_FRAME_ASPECT, 9);
    const height = mercatorY(frame.north) - mercatorY(frame.south);
    expect((mercatorY(51.54) - mercatorY(51.5)) / height).toBeCloseTo(0.6, 9);
  });

  it("is never under a kilometre across", () => {
    const frame = frameOf([[2.35, 48.85], [2.3501, 48.8501]]);
    const metres = radians(frame.east - frame.west) * 6_371_008.8 * Math.cos(radians(48.85005));
    expect(metres).toBeCloseTo(1000, 0);
    expect(aspect(frame)).toBeCloseTo(ROUTE_FRAME_ASPECT, 9);
  });

  it("runs east past 180 for a route across the date line", () => {
    const points: Coordinate[] = [[179.99, -17.7], [-180, -17.71], [-179.98, -17.72]];
    expect(routeBounds(points)).toEqual({ west: 179.99, south: -17.72, east: 180.02, north: -17.7 });
    const frame = routeFrame([encodePolyline(points)]);
    expect(frame.west).toBeLessThan(179.99);
    expect(frame.east).toBeGreaterThan(180.02);
    expect(frameOf([...points].reverse())).toEqual(frame);
  });
});

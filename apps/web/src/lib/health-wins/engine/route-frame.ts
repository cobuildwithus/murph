import { decodePolyline, latitudeAt, mercatorY, type Coordinate } from "../../game/progress/route-geometry";

/** The card's map and its painting are 3:2. */
export const ROUTE_FRAME_ASPECT = 1.5;
// The route fills this much of the frame's binding side, as the app frames a route.
const FILL = 0.6;
const MIN_WIDTH_M = 1000;
const EARTH_RADIUS_M = 6_371_008.8;

const radians = (degrees: number) => degrees * Math.PI / 180;
const degrees = (radians: number) => radians * 180 / Math.PI;

/** East can extend beyond 180 degrees to keep a date-line crossing continuous. */
export function routeBounds(points: readonly Coordinate[]) {
  if (points.length === 0) throw new RangeError("A route needs at least one point.");
  const longitudes = points.map(([lon]) => lon === 180 ? -180 : lon).sort((a, b) => a - b);
  let west = longitudes[0]!;
  let east = longitudes[longitudes.length - 1]!;
  // The shortest enclosing interval is the complement of the largest empty gap.
  let largestGap = west + 360 - east;
  for (let i = 1; i < longitudes.length; i++) {
    const previous = longitudes[i - 1]!;
    const next = longitudes[i]!;
    if (next - previous > largestGap) {
      largestGap = next - previous;
      west = next;
      east = previous + 360;
    }
  }
  const latitudes = points.map(([, lat]) => lat);
  return { west, south: Math.min(...latitudes), east, north: Math.max(...latitudes) };
}

export type RouteFrame = ReturnType<typeof routeBounds>;

/**
 * The picture around the shared paths: 3:2 on the web map's projection,
 * centered on them, with the route filling 60% of the binding side and at
 * least a kilometre across. It reveals no more than the paths themselves.
 */
export function routeFrame(paths: readonly string[]): RouteFrame {
  const bounds = routeBounds(paths.flatMap(decodePolyline));
  const top = mercatorY(bounds.north), bottom = mercatorY(bounds.south);
  const middle = (top + bottom) / 2, longitude = (bounds.west + bounds.east) / 2;
  // On the projection, a metre spans 1 / (R cos latitude) radians of longitude.
  const shortest = MIN_WIDTH_M / (EARTH_RADIUS_M * Math.cos(radians(latitudeAt(middle))));
  const across = Math.max(radians(bounds.east - bounds.west) / FILL, (top - bottom) * ROUTE_FRAME_ASPECT / FILL, shortest);
  const half = across / 2, halfHeight = across / ROUTE_FRAME_ASPECT / 2;
  return {
    west: longitude - degrees(half),
    south: latitudeAt(middle - halfHeight),
    east: longitude + degrees(half),
    north: latitudeAt(middle + halfHeight),
  };
}

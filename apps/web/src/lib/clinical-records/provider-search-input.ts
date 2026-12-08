import { RequestInputError } from "@murphai/hosted-execution/request-input";
import type { DirectoryLocality, LocationCell } from "./directory-geography";

const US_REGIONS = new Set((
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND " +
  "OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AS GU MP PR VI UM"
).split(" "));

function decodeGeoHeader(headers: Headers, name: string, maxLength: number): string | null {
  const raw = headers.get(name);
  // One UTF-16 code unit can take up to nine characters in percent-encoded UTF-8.
  if (!raw || raw.length > 9 * maxLength) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length <= maxLength ? decoded : null;
  } catch {
    return null;
  }
}

export function readNetworkLocality(headers: Headers): DirectoryLocality | null {
  // Only use ingress-provided hints. A standalone server receives caller-supplied headers.
  if (process.env.VERCEL !== "1") return null;
  const country = decodeGeoHeader(headers, "x-vercel-ip-country", 2);
  if (country?.toLowerCase() !== "us") return null;
  const region = decodeGeoHeader(headers, "x-vercel-ip-country-region", 2);
  if (!region || !/^[A-Za-z]{2}$/u.test(region) || !US_REGIONS.has(region.toUpperCase())) return null;
  const city = decodeGeoHeader(headers, "x-vercel-ip-city", 100);
  if (!city || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'’-]*$/u.test(city)) return null;
  return { city: city.trimEnd(), state: region.toUpperCase() };
}

export function readLocationCell(value: unknown): LocationCell | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || !("lat" in value) || !("lon" in value)
    || Object.keys(value).length !== 2) throw new RequestInputError("Invalid provider search.");
  const { lat, lon } = value;
  // The US envelope, from American Samoa to Alaska and from the Virgin Islands west past
  // the date line to Guam and the Northern Mariana Islands.
  if (typeof lat !== "number" || typeof lon !== "number" || !Number.isInteger(lat * 10)
    || !Number.isInteger(lon * 10) || lat < -15 || lat > 72 || Math.abs(lon) > 180
    || (lon > -64 && lon < 144)) throw new RequestInputError("Invalid provider search.");
  return { lat, lon };
}

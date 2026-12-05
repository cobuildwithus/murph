import { toLocalDayKey } from "@murphai/contracts";

export interface TimeZones {
  publishedZone?: string | null;
  profileZone?: string | null;
}

export function earningDay(instant: Date, { publishedZone, profileZone }: TimeZones) {
  return toLocalDayKey(instant, publishedZone ?? profileZone ?? "UTC");
}

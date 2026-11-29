import {
  addDaysToIsoDate,
  formatTimeZoneDateTimeParts,
  normalizeIanaTimeZone,
  resolveFloatingIsoTimestampInTimeZone,
} from "@murphai/contracts/time";

/** Null means send now. Resolve tomorrow's local opening across clock changes. */
export function nextAgeTextAttempt(now: Date, timeZone: string | null): Date | null {
  const zone = normalizeIanaTimeZone(timeZone);
  const retry = new Date(now.getTime() + 3_600_000);
  if (!zone) return retry;
  const { dayKey, hour } = formatTimeZoneDateTimeParts(now, zone);
  if (hour >= 9 && hour < 21) return null;
  const day = hour < 9 ? dayKey : addDaysToIsoDate(dayKey, 1);
  const opening = resolveFloatingIsoTimestampInTimeZone(`${day}T09:00:00`, zone);
  return opening ? new Date(opening.timestamp) : retry;
}

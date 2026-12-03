import { formatTimeZoneDateTimeParts, normalizeIanaTimeZone, toLocalDayKey } from "@murphai/contracts";
import { isRecord } from "../primitives";
import { day } from "./engine/model";

export function localBedtime(row: unknown) {
  if (
    !isRecord(row) ||
    typeof row.date !== "string" ||
    !day(row.date) ||
    typeof row.timeZone !== "string" ||
    !normalizeIanaTimeZone(row.timeZone) ||
    typeof row.startAt !== "string" ||
    typeof row.endAt !== "string" ||
    !(Date.parse(row.startAt) < Date.parse(row.endAt)) ||
    toLocalDayKey(row.endAt, row.timeZone) !== row.date
  )
    return null;
  const { hour, minute } = formatTimeZoneDateTimeParts(row.startAt, row.timeZone);
  return { date: row.date, minute: hour * 60 + minute };
}

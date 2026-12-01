import { createHash } from "node:crypto";
import { normalizeDoctorText } from "./doctor-query";

/** Shared by saved requests and search hydration; contains no member identity. */
export function clinicalDoctorOfficeKey(office: {
  doctorDisplayName: string;
  practiceName: string | null;
  city: string | null;
  state: string | null;
}): string {
  return createHash("sha256").update(JSON.stringify([
    normalizeDoctorText(office.practiceName) || normalizeDoctorText(office.doctorDisplayName),
    normalizeDoctorText(office.city), normalizeDoctorText(office.state),
  ])).digest("hex");
}

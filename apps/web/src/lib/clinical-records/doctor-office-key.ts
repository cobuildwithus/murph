import { createHash } from "node:crypto";
import { normalizeDoctorText } from "./doctor-query";

/**
 * Shared by saved requests and search hydration; contains no member identity. A doctor
 * without a practice is keyed by NPI when there is one, so a fuller display name (a middle
 * name or credential added later) keeps the same request.
 */
export function clinicalDoctorOfficeKey(office: {
  doctorDisplayName: string;
  npi?: string | null;
  practiceName: string | null;
  city: string | null;
  state: string | null;
}): string {
  return createHash("sha256").update(JSON.stringify([
    normalizeDoctorText(office.practiceName) || (office.npi ? `npi ${office.npi}` : normalizeDoctorText(office.doctorDisplayName)),
    normalizeDoctorText(office.city), normalizeDoctorText(office.state),
  ])).digest("hex");
}

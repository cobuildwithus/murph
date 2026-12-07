import { MURPH_PUBLIC_SITE_URL } from "../site-metadata";
import { cleanProviderName } from "./provider-display";
import { resolveClinicalProviderDirectoryEntry } from "./provider-directory-store";

const MEDICAL_RECORDS_LINK_PATH = "/connect/medical-records";

/**
 * The link Murph texts for a place: the app opens Find on it, and a browser
 * shows the link page. It carries only the public directory id, so a link
 * preview can name the place without anything about the member.
 */
export function medicalRecordsConnectUrl(providerId: string): string {
  const url = new URL(MEDICAL_RECORDS_LINK_PATH, MURPH_PUBLIC_SITE_URL);
  url.searchParams.set("provider", providerId);
  return url.toString();
}

/** The place a link names, written the way Murph texts it; none for a missing or unknown id. */
export function medicalRecordsLinkPlace(providerId: unknown): { id: string; name: string } | null {
  const entry = typeof providerId === "string" ? resolveClinicalProviderDirectoryEntry(providerId) : null;
  return entry && { id: entry.id, name: cleanProviderName(entry.brandName) };
}

/** The one address of a link's preview card: the place's own, or the plain card for none. */
export function medicalRecordsCardPath(place: { id: string } | null): string {
  return `${MEDICAL_RECORDS_LINK_PATH}/card${place ? `?provider=${encodeURIComponent(place.id)}` : ""}`;
}

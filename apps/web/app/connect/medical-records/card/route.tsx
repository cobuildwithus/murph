import { ImageResponse } from "next/og";

import { medicalRecordsCardPath, medicalRecordsLinkPlace } from "@/src/lib/clinical-records/medical-records-link";

import { loadMurphHeroOgAssets, OG_SIZE } from "../../../_og/og-shared";
import { MedicalRecordsShareCard } from "../medical-records-share-card";

/**
 * The preview image for a medical records link, `?provider=<id>` like the
 * link itself. It names only a place the public directory lists. Any other
 * address redirects to the card's one address, the plain card for an unknown
 * id, so every card rendered and cached is a real place.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const place = medicalRecordsLinkPlace(url.searchParams.get("provider"));
  const card = medicalRecordsCardPath(place);
  if (`${url.pathname}${url.search}` !== card) return Response.redirect(new URL(card, url), 307);
  const { fonts, logoDataUri } = await loadMurphHeroOgAssets();
  return new ImageResponse(<MedicalRecordsShareCard logoDataUri={logoDataUri} place={place?.name ?? null} />, { ...OG_SIZE, fonts });
}

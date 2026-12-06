import { ImageResponse } from "next/og";

import { medicalRecordsLinkPlace } from "@/src/lib/clinical-records/medical-records-link";

import { loadMurphHeroOgAssets, OG_SIZE } from "../../../_og/og-shared";
import { MedicalRecordsShareCard } from "../medical-records-share-card";

/**
 * The preview image for a medical records link, `?provider=<id>` like the
 * link itself. It names only a place the public directory lists; any other
 * id gets the plain card.
 */
export async function GET(request: Request): Promise<Response> {
  const place = medicalRecordsLinkPlace(new URL(request.url).searchParams.get("provider"))?.name ?? null;
  const { fonts, logoDataUri } = await loadMurphHeroOgAssets();
  return new ImageResponse(<MedicalRecordsShareCard logoDataUri={logoDataUri} place={place} />, { ...OG_SIZE, fonts });
}

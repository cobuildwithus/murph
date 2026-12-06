import { ImageResponse } from "next/og";

import { medicalRecordsLinkPlace } from "@/src/lib/clinical-records/medical-records-link";

import { loadMurphHeroOgAssets, MurphHeroOg, OG_SIZE } from "../../../_og/og-shared";

/**
 * The preview image for a medical records link, `?provider=<id>` like the
 * link itself. It names only a place the public directory lists; any other
 * id gets the plain card. The whole card is laid out here, in the Murph share
 * frame.
 */
export async function GET(request: Request): Promise<Response> {
  const place = medicalRecordsLinkPlace(new URL(request.url).searchParams.get("provider"))?.name;
  const { fonts, logoDataUri } = await loadMurphHeroOgAssets();
  const card = place
    ? { headline: place, headlineFontSize: placeFontSize(place), subtext: "Connect your medical records." }
    : { headline: "Connect your\nmedical records.", headlineFontSize: 78, subtext: "From your doctor or hospital." };
  return new ImageResponse(<MurphHeroOg logoDataUri={logoDataUri} subtextFontSize={30} {...card} />, { ...OG_SIZE, fonts });
}

// Long names step down so they still fit beside the mark.
function placeFontSize(place: string): number {
  if (place.length <= 24) return 88;
  return place.length <= 48 ? 68 : 52;
}

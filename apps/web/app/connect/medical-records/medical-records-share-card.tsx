import { MurphHeroOg } from "../../_og/murph-hero-og";

/**
 * The medical records link unfurl, the whole card in one place: the place in
 * big type over "Connect your medical records.", or the plain card when the
 * link names no known place, on the shared Murph share frame. Rendered by the
 * card route (satori) and the screenshots study, so they cannot drift.
 */
export function MedicalRecordsShareCard({ logoDataUri, place }: { logoDataUri: string; place: string | null }) {
  const card = place
    ? { headline: place, headlineFontSize: placeFontSize(place), subtext: "Connect your medical records." }
    : { headline: "Connect your\nmedical records.", headlineFontSize: 78, subtext: "From your doctor or hospital." };
  return <MurphHeroOg logoDataUri={logoDataUri} subtextFontSize={30} {...card} />;
}

// Long names step down so they still fit beside the mark.
function placeFontSize(place: string): number {
  if (place.length <= 24) return 88;
  return place.length <= 48 ? 68 : 52;
}

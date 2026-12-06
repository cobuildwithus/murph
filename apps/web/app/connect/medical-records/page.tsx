import type { Metadata } from "next";

import {
  LINK_PAGE_LINK_CLASS,
  LINK_PAGE_PILL_CLASS,
  LinkPageFrame,
  LinkPageScreen,
  linkPageHeadline,
} from "@/src/components/link-page/link-page-shell";
import { MEDICAL_RECORDS_LINK_PATH, medicalRecordsLinkPlace } from "@/src/lib/clinical-records/medical-records-link";
import {
  createMurphOgImageRef,
  createMurphPageMetadata,
  MURPH_IOS_APP_STORE_URL,
  MURPH_NOINDEX_PAGE_ROBOTS,
} from "@/src/lib/site-metadata";

type MedicalRecordsLinkPageProps = { searchParams: Promise<{ provider?: string | string[] }> };

async function readPlace(props: MedicalRecordsLinkPageProps) {
  return medicalRecordsLinkPlace((await props.searchParams).provider);
}

/**
 * The link preview: the place's own card under "Connect <place> to Murph", or
 * the records connect page's title and the plain card when the link names no
 * known place. The image route reads the id itself, since a metadata image
 * file never sees the query.
 */
export async function generateMetadata(props: MedicalRecordsLinkPageProps): Promise<Metadata> {
  const place = await readPlace(props);
  const title = place ? `Connect ${place.name} to Murph` : "Connect medical records | Murph";
  const card = `${MEDICAL_RECORDS_LINK_PATH}/card${place ? `?provider=${encodeURIComponent(place.id)}` : ""}`;
  const image = createMurphOgImageRef({ alt: title, url: card });
  return {
    ...createMurphPageMetadata({
      description: "Open this on your iPhone to connect your medical records in the Murph app.",
      openGraph: { images: [image], type: "website" },
      robots: MURPH_NOINDEX_PAGE_ROBOTS,
      title,
      twitter: { images: [image] },
    }),
    referrer: "no-referrer",
  };
}

/**
 * `withmurph.ai/connect/medical-records?provider=<id>`: the app opens Find on
 * that place. A browser gets this page, which offers the app, and the website's
 * records connect page for someone who cannot use it.
 */
export default async function MedicalRecordsLinkPage(props: MedicalRecordsLinkPageProps) {
  const place = await readPlace(props);
  return (
    <LinkPageFrame>
      <LinkPageScreen
        actions={(
          <>
            <a className={LINK_PAGE_PILL_CLASS} href={MURPH_IOS_APP_STORE_URL}>Get the app</a>
            <a className={LINK_PAGE_LINK_CLASS} href="/records/connect?launch=clinical-records">Connect on the web instead</a>
          </>
        )}
        announceDetail={false}
        detail="It's an iPhone app. Get it, then tap the link in your text again."
        title={linkPageHeadline(`Connect ${place?.name ?? "your medical records"} in Murph`)}
      />
    </LinkPageFrame>
  );
}

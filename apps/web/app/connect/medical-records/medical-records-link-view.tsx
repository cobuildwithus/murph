import {
  LINK_PAGE_LINK_CLASS,
  LINK_PAGE_PILL_CLASS,
  LinkPageScreen,
  linkPageHeadline,
} from "@/src/components/link-page/link-page-shell";
import { MURPH_IOS_APP_STORE_URL } from "@/src/lib/site-metadata";

/**
 * What a browser shows for a medical records link: the place it names, the
 * app, and the website's records connect page for someone who cannot use it.
 */
export function MedicalRecordsLinkView({ place }: { place: string | null }) {
  return (
    <LinkPageScreen
      actions={(
        <>
          <a className={LINK_PAGE_PILL_CLASS} href={MURPH_IOS_APP_STORE_URL}>Get the app</a>
          <a className={LINK_PAGE_LINK_CLASS} href="/records/connect?launch=clinical-records">Connect on the web instead</a>
        </>
      )}
      announceDetail={false}
      detail="It's an iPhone app. Get it, then tap the link in your text again."
      title={linkPageHeadline(`Connect ${place ?? "your medical records"} in Murph`)}
    />
  );
}

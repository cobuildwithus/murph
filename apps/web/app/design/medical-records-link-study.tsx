import { MedicalRecordsLinkView } from "@/app/connect/medical-records/medical-records-link-view";
import { MedicalRecordsShareCard } from "@/app/connect/medical-records/medical-records-share-card";
import { LinkPageSurface } from "@/src/components/link-page/link-page-shell";

import { ScaledSharePreview } from "./scaled-share-preview";

const PLACE = "Brindle Falls Pediatrics";

/**
 * The production `/connect/medical-records?provider=<id>` page a browser shows
 * when the Murph app did not take the link, and its link previews for a known
 * place and for a link that names none. Preview only; the links are inert.
 */
export function MedicalRecordsLinkStudy() {
  return (
    <div className="flex flex-col gap-8" data-design-study="medical-records-link" id="medical-records-link">
      <div className="grid items-start gap-6 md:grid-cols-2">
        {[{ id: "place", label: "A known place", place: PLACE }, { id: "plain", label: "No known place", place: null }].map((state) => (
          <figure className="flex flex-col gap-3" key={state.id}>
            <figcaption className="font-mono text-xs uppercase tracking-[0.12em] text-muted-foreground">{state.label}</figcaption>
            <div className="flex min-h-[40rem] flex-col overflow-hidden rounded-3xl" data-design-state={state.id} id={`medical-records-link-${state.id}`} inert>
              <LinkPageSurface>
                <MedicalRecordsLinkView place={state.place} />
              </LinkPageSurface>
            </div>
          </figure>
        ))}
      </div>
      <div className="grid items-start gap-6 md:grid-cols-2">
        {[{ id: "place", label: "Preview for a known place", place: PLACE }, { id: "plain", label: "Preview without one", place: null }].map((state) => (
          <figure className="flex flex-col gap-3" data-design-state={`preview-${state.id}`} id={`medical-records-link-preview-${state.id}`} key={state.id}>
            <figcaption className="font-mono text-xs uppercase tracking-[0.12em] text-muted-foreground">{state.label}</figcaption>
            <div inert>
              <ScaledSharePreview frameId={`medical-records-link-preview-${state.id}`}>
                <MedicalRecordsShareCard logoDataUri="/logo.svg" place={state.place} />
              </ScaledSharePreview>
            </div>
          </figure>
        ))}
      </div>
    </div>
  );
}

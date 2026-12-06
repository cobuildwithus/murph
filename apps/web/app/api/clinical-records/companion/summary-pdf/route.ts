import { dmSans400FontPath, dmSans600FontPath, fraunces600FontPath } from "@/app/font-files";
import { renderMedicalSummaryPdf } from "@murphai/query/medical-summary-pdf";
import { scheduleBrowserVaultRefresh } from "@/src/lib/browser-vault/session-handler";
import { clinicalRecordsError } from "@/src/lib/clinical-records/errors";
import { withClinicalJsonError } from "@/src/lib/clinical-records/http";
import { loadPublishedCompanionMetricReplica } from "@/src/lib/device-sync/companion-numbers";
import { assertPrivateHealthAuthority, withInputAuthority } from "@/src/lib/health-wins/input-authority";
import { requireActiveHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";

function unavailable() {
  return clinicalRecordsError({ code: "SUMMARY_UNAVAILABLE", httpStatus: 503, retryable: true,
    message: "Your medical summary could not load. Try again shortly." });
}

export const GET = withClinicalJsonError(async (request: Request) => {
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request);
  return withInputAuthority(() => assertPrivateHealthAuthority(auth), async () => {
    const memberId = auth.member.id;
    const result = await loadPublishedCompanionMetricReplica({
      memberId, signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
      requestedShards: ["core", "labs"], metricKeys: [],
    }).catch(() => { throw unavailable(); });
    const summary = result.state === "ready" && result.freshness === "fresh" &&
      "medicalSummary" in result.client.replica ? result.client.replica.medicalSummary : null;
    if (!summary) {
      scheduleBrowserVaultRefresh(memberId);
      throw clinicalRecordsError({ code: "SUMMARY_NOT_READY", httpStatus: 503, retryable: true,
        message: "Your records are being refreshed. Try again shortly." });
    }
    if (!summary.sections.length) throw clinicalRecordsError({ code: "SUMMARY_EMPTY", httpStatus: 404,
      message: "There are no medical records to export yet." });
    const pdf = await renderMedicalSummaryPdf(summary, new Date().toISOString().slice(0, 10),
      { body: dmSans400FontPath, bold: dmSans600FontPath, heading: fraunces600FontPath })
      .catch(() => { throw unavailable(); });
    return new Response(new Uint8Array(pdf), { headers: {
      "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="medical-summary.pdf"',
      "Cache-Control": "no-store",
    } });
  });
});

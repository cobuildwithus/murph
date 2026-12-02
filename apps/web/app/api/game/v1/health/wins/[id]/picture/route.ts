import { clientUnits } from "@/src/lib/companion/client-info";
import { readCombineCandidateSpec } from "@/src/lib/health-wins/combine";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { assertPrivateHealthAuthority } from "@/src/lib/health-wins/input-authority";
import { readPayoffCandidateSpec } from "@/src/lib/health-wins/payoff";
import { visiblePostCardPicture } from "@/src/lib/health-wins/pictures/post";
import { cardPictureResponse, renderCardPicture } from "@/src/lib/health-wins/pictures/render";
import { readRecordedCandidatePostId } from "@/src/lib/health-wins/recorded-activities";
import { healthCandidateId, type HealthIdContext } from "@/src/lib/health-wins/request";
import { readSeeYoursCandidateSpec } from "@/src/lib/health-wins/see-yours";
import { readCurrentCandidateSpec } from "@/src/lib/health-wins/wins";

export const runtime = "nodejs";
export const maxDuration = 30;

export const GET = withHealthRoute(async (request, auth, context: HealthIdContext) => {
  const id = await healthCandidateId(context);
  const { signal } = request;
  if (id.startsWith("activity:")) {
    const postId = await readRecordedCandidatePostId(auth, id);
    return visiblePostCardPicture(auth, postId, id, signal);
  }
  let spec;
  if (id.startsWith("mine:")) {
    spec = await readSeeYoursCandidateSpec(auth, id, clientUnits(request), signal);
  } else if (id.startsWith("combine:")) {
    spec = await readCombineCandidateSpec(auth, id, signal);
  } else if (id.startsWith("game:")) {
    spec = await readPayoffCandidateSpec(auth, id, signal);
  } else {
    spec = await readCurrentCandidateSpec(auth, id, signal);
  }
  const png = await renderCardPicture(spec, signal);
  await assertPrivateHealthAuthority(auth);
  return cardPictureResponse(png);
});

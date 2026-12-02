import { readCombineCards } from "@/src/lib/health-wins/combine";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { combineSessionParam, type HealthIdContext } from "@/src/lib/health-wins/request";
import { jsonOk } from "@/src/lib/hosted-onboarding/http";

export const GET = withHealthRoute(async (request, auth, context: HealthIdContext) => {
  return jsonOk(await readCombineCards(auth, await combineSessionParam(context), request.signal));
});

import * as z from "@murphai/contracts/zod-runtime";
import { parseGameSchedule, parseGameTermsLengthDays } from "@/src/lib/game/command";
import { withGameRuleErrors } from "@/src/lib/game/http/errors";
import { GAME_DEFAULT_LENGTH_DAYS, validSchedule } from "@/src/lib/game/rules";
import { normalizeGameText } from "@/src/lib/game/text";
import { consumeTimeQuoteBudget, quoteTimeTask } from "@/src/lib/health-time/read";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { readHealthBody } from "@/src/lib/health-wins/request";

const body = z.strictObject({ text: z.string(), schedule: z.unknown().optional(), lengthDays: z.unknown().optional() });

export const POST = withHealthRoute(async (request, auth) => {
  await consumeTimeQuoteBudget(auth.member.id);
  const input = await readHealthBody(request, body);
  return withGameRuleErrors(async () => {
    const text = normalizeGameText(input.text, "Task");
    const lengthDays = input.lengthDays === undefined ? GAME_DEFAULT_LENGTH_DAYS : parseGameTermsLengthDays(input.lengthDays);
    const game = input.schedule === undefined ? undefined : { lengthDays, schedule: validSchedule(parseGameSchedule(input.schedule), lengthDays) };
    return Response.json({ amount: await quoteTimeTask(auth, text, request.signal, game) });
  });
});

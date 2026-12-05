import * as z from "@murphai/contracts/zod-runtime";
import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { cleanTimeTask } from "@/src/lib/health-time/task-input";
import { resolveTimeTask } from "@/src/lib/health-time/task-resolver";
import { assertHealthTimeEnabled } from "@/src/lib/health-wins/flag";
import { withHealthRoute } from "@/src/lib/health-wins/http";
import { assertPrivateHealthAuthority, withInputAuthority } from "@/src/lib/health-wins/input-authority";
import { readHealthBody } from "@/src/lib/health-wins/request";

const taskBody = z.strictObject({ text: z.string().max(200) });

export const POST = withHealthRoute(async (request, auth) => {
  const memberId = auth.member.id;
  assertHealthTimeEnabled(memberId);
  const { text } = await readHealthBody(request, taskBody);
  const task = cleanTimeTask(text);
  if (!task) throw new RequestInputError("Invalid challenge task.");
  const resolution = await withInputAuthority(async () => {
    assertHealthTimeEnabled(memberId);
    await assertPrivateHealthAuthority(auth);
  }, () => resolveTimeTask(task, memberId, request.signal));
  // A future quote can price this resolution after the same authority checks.
  return Response.json(resolution ?? { decided: false });
});

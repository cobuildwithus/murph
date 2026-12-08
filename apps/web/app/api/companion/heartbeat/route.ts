import { assertActiveHostedMemberAccessAllowed } from "@/src/lib/hosted-onboarding/member-access";
import { companionHeartbeatSchema } from "@murphai/hosted-execution/companion-presence";
import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { parseRequestJson, readRawBodyBuffer } from "@/src/lib/http";
import { requireHostedMemberAuthFromBearerToken } from "@/src/lib/hosted-onboarding/request-auth";
import { jsonOk, withJsonError } from "@/src/lib/device-sync/settings-http";
import { getPrisma } from "@/src/lib/prisma";
import { recordCompanionHeartbeat } from "@/src/lib/companion/presence";
import { readCompanionClientInfo } from "@/src/lib/companion/client-info";

async function readHeartbeat(request: Request) {
  const body = await readRawBodyBuffer(request, { limitBytes: 128 });
  const parsed = companionHeartbeatSchema.safeParse(parseRequestJson(body.toString("utf8")));
  if (!parsed.success) throw new RequestInputError("Invalid companion heartbeat.");
  return parsed.data;
}

export const POST = withJsonError(async (request: Request) => {
  const prisma = getPrisma();
  const auth = await requireHostedMemberAuthFromBearerToken(request, prisma);
  const heartbeat = await readHeartbeat(request).catch(async error => {
    // Valid writes check admission under the member lock. Preserve admission error
    // precedence for malformed requests, which never reach that transaction.
    await assertActiveHostedMemberAccessAllowed({ memberId: auth.member.id, prisma });
    throw error;
  });
  await recordCompanionHeartbeat(auth.member.id, heartbeat.state, readCompanionClientInfo(request.headers));
  return jsonOk({ recorded: true });
});

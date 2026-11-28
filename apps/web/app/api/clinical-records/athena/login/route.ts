import { renderAthenaLoginPage } from "@/src/lib/clinical-records/athena-login-page";
import { readAthenaLoginDestination } from "@/src/lib/clinical-records/control-plane";

export async function GET(request: Request): Promise<Response> {
  const state = new URL(request.url).searchParams.get("state") ?? "";
  const destination = await readAthenaLoginDestination(state).catch(() => null);
  return renderAthenaLoginPage(destination);
}

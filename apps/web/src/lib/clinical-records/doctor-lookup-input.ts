import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { readJsonObject } from "../http";
import { readLocationCell } from "./provider-search-input";
import type { DoctorSearchInput } from "./doctor-query";

const MAX_BODY_BYTES = 4096;
export async function readDoctorLookupInput(request: Request): Promise<DoctorSearchInput> {
  const body = await readJsonObject(request, { limitBytes: MAX_BODY_BYTES });
  if (Object.keys(body).some(key => !["query", "city", "state", "near"].includes(key))
    || typeof body.query !== "string" || !body.query.trim() || body.query.length > 120) throw new RequestInputError("Invalid doctor lookup.");
  for (const key of ["city", "state"]) {
    if (body[key] !== undefined && (typeof body[key] !== "string" || body[key].length > 120)) throw new RequestInputError("Invalid doctor lookup.");
  }
  return { query: body.query, city: typeof body.city === "string" ? body.city : null,
    state: typeof body.state === "string" ? body.state : null, near: readLocationCell(body.near) };
}

export async function doctorLookupGet(): Promise<Response> {
  return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Doctor lookup only allows POST." } }, {
    headers: { Allow: "POST", "Cache-Control": "no-store" }, status: 405,
  });
}

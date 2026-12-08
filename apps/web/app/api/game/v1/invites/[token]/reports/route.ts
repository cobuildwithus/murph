import { gameCommandRoute } from "@/src/lib/game/http/command-route";

/** Report an invite before accepting it: who sent it, or the task and stake they wrote. */
export const POST = gameCommandRoute("token", (token, body) => ({ ...body, gameId: undefined, token, type: "report" }));

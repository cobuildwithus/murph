import { gameCommandRoute } from "@/src/lib/game/http/command-route";

export const POST = gameCommandRoute("token", (token, body) => ({ ...body, token, type: "negotiate" }));

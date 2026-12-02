import { gameCommandRoute } from "@/src/lib/game/http/command-route";

export const POST = gameCommandRoute("id", (gameId, body) => ({ ...body, gameId, type: "proposeChange" }));

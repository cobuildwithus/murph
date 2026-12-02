import { gameCommandRoute } from "@/src/lib/game/http/command-route";

export const PUT = gameCommandRoute("id", (gameId, body) => ({ ...body, type: "editTerms", gameId }));

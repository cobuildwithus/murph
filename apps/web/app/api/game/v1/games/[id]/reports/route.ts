import { gameCommandRoute } from "@/src/lib/game/http/command-route";

// The path names the game; a token in the body never redirects it to an invite.
export const POST = gameCommandRoute("id", (gameId, body) => ({ ...body, gameId, token: undefined, type: "report" }));

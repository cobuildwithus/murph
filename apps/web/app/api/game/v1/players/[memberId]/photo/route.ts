import { gameCommandRoute } from "@/src/lib/game/http/command-route";

export const PUT = gameCommandRoute("memberId", (memberId, body) => ({ ...body, memberId, type: "setPlayerPhoto" }));

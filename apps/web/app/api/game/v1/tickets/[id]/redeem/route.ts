import { gameCommandRoute } from "@/src/lib/game/http/command-route";

export const POST = gameCommandRoute("id", ticketId => ({ ticketId, type: "redeem" }), { body: false });

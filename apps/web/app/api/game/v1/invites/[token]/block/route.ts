import { gameCommandRoute } from "@/src/lib/game/http/command-route";

/** Block whoever sent this invite. */
export const PUT = gameCommandRoute("token", token => ({ token, type: "block" }), { body: false });

import { gameCommandRoute } from "@/src/lib/game/http/command-route";

export const PUT = gameCommandRoute("memberId", memberId => ({ memberId, type: "block" }), { body: false });

export const DELETE = gameCommandRoute("memberId", memberId => ({ memberId, type: "unblock" }), { body: false });

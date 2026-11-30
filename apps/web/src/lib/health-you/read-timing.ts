import { GameRequestTiming } from "../game/http/timing";

export type ReadKind = "you" | "age" | "week" | "sleep" | "fitness" | "lifestyle" | "blood" | "marker";

export class YouReadTiming extends GameRequestTiming {
  cache: "unchecked" | "hit" | "stale" | "miss" | "joined" | "preview" = "unchecked";

  constructor() {
    super("game.health.you.read.timing");
  }
}

import { isGameEnabled as isHealthEnabled } from "../game/access";
import { gameNotFound } from "../game/http/errors";

export { isHealthEnabled };

export function assertHealthEnabled(): void {
  if (!isHealthEnabled()) throw gameNotFound();
}

export function healthRecordCapability() {
  if (isHealthEnabled()) return { timed: true, route: true, named: true } as const;
}

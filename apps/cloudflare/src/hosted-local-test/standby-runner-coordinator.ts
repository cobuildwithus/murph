import {
  readHostedStandbyMode,
  readHostedStandbyTarget,
} from "../standby-runner-contract.ts";
import {
  StandbyRunnerCoordinatorDurableObject,
} from "../worker/standby-runner-coordinator-durable-object.ts";

export function resolveHostedLocalTestStandbyTarget(
  environment: Readonly<Record<string, unknown>>,
): number {
  const mode = readHostedStandbyMode(environment);
  const target = readHostedStandbyTarget(environment);
  return mode === "off" ? 0 : target;
}

/**
 * Hosted-local E2E tests exercise warm standby regardless of the local
 * wall-clock hour, so ignore the production overnight quiet window here while
 * keeping all test overrides outside the production Worker graph.
 */
export class HostedLocalTestStandbyRunnerCoordinatorDurableObject
  extends StandbyRunnerCoordinatorDurableObject
{
  protected override effectiveConfiguredTarget(
    environment: Readonly<Record<string, unknown>>,
  ): number {
    return resolveHostedLocalTestStandbyTarget(environment);
  }
}

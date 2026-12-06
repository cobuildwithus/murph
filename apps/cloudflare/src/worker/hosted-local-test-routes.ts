import {
  resolveHostedLocalTestStandbyTarget,
} from "../hosted-local-test/standby-runner-coordinator.ts";
import {
  handleDeployContainerSmokeRoute,
} from "./route-handlers/deploy-smoke.ts";
import {
  testArtifactRoutes,
} from "./route-handlers/test-artifacts.ts";
import {
  testDirectR2Routes,
} from "./route-handlers/test-direct-r2.ts";
import {
  testRunnerRoutes,
} from "./route-handlers/test-runner.ts";
import {
  testStandbyRoutes,
} from "./route-handlers/test-standby.ts";
import {
  testTemporalMailboxSignalFaultRoutes,
} from "./route-handlers/test-temporal-mailbox-signal-fault.ts";
import {
  workerInternalRoutes,
} from "./internal-routes.ts";

const hostedLocalWorkerInternalRoutes = workerInternalRoutes.map((route) =>
  route.name === "deploy-container-smoke"
    ? {
        ...route,
        handle(context: Parameters<typeof handleDeployContainerSmokeRoute>[0]) {
          return handleDeployContainerSmokeRoute(
            context,
            false,
            resolveHostedLocalTestStandbyTarget,
          );
        },
      }
    : route,
);

export const hostedLocalTestInternalRoutes = [
  ...testArtifactRoutes,
  ...testRunnerRoutes,
  ...testStandbyRoutes,
  ...testTemporalMailboxSignalFaultRoutes,
  ...testDirectR2Routes,
  ...hostedLocalWorkerInternalRoutes,
] as const;

import { isHostedStandbyClaimId } from "@murphai/hosted-execution/runtime-owner";
export { isHostedStandbyClaimId } from "@murphai/hosted-execution/runtime-owner";
import { readHostedRunnerActiveReleaseId, readHostedRunnerBankFromName, readHostedRunnerDeployment } from "./hosted-runner-release.ts";
import type {
  HostedExecutionContainerStubLike,
  RunnerContainerEnsureReadyForProcessingResult,
} from "./runner-container.js";
import type { HostedWorkspaceInvocationProcessingMode } from "@murphai/hosted-execution/runtime-control";

export const HOSTED_RUNNER_REGION = "GLOBAL" as const;
// Only persisted legacy standby identities use a geographic region.
export const HOSTED_STANDBY_REGION = "ENAM" as const;
export type HostedRunnerRegion = typeof HOSTED_RUNNER_REGION | typeof HOSTED_STANDBY_REGION;
export const HOSTED_STANDBY_LOCATION_HINT = "enam" as const;
// A distributed claim and bind need room for both RPCs. Keep the optional
// handoff bounded so an unavailable pool still falls back within one second.
export const HOSTED_STANDBY_CLAIM_TIMEOUT_MS = 1_000;
export const HOSTED_STANDBY_READY_TIMEOUT_MS = 75_000;
export const HOSTED_STANDBY_ORPHAN_GRACE_MS = 2 * 60_000;
export const HOSTED_STANDBY_RETRY_MS = 30_000;
export const HOSTED_STANDBY_QUIET_TIME_ZONE = "America/New_York" as const;
export const HOSTED_STANDBY_QUIET_START_HOUR = 1;
export const HOSTED_STANDBY_QUIET_END_HOUR = 6;

let hostedStandbyQuietHourFormatter: Intl.DateTimeFormat | null = null;

function readHostedStandbyQuietHourFormatter(): Intl.DateTimeFormat {
  hostedStandbyQuietHourFormatter ??= new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hourCycle: "h23",
    timeZone: HOSTED_STANDBY_QUIET_TIME_ZONE,
  });
  return hostedStandbyQuietHourFormatter;
}

export type HostedStandbyMode = "allocate" | "off" | "shadow";

export interface HostedStandbyClaimRequest {
  claimId: string;
  deadlineAtEpochMs: number;
  releaseId: string;
  region: HostedRunnerRegion;
}

export type HostedStandbyClaimResult =
  | {
      outcome: "claimed";
      slotName: string;
    }
  | {
      outcome: "deadline_expired" | "disabled" | "no_ready_slot" | "stale_release";
    };

export interface HostedStandbyCoordinatorState {
  provisioningSlotNames: string[];
  readySlotNames: string[];
  releaseId: string | null;
  region: HostedRunnerRegion;
}

export interface HostedStandbyCoordinatorStubLike {
  claimReadyStandby(input: HostedStandbyClaimRequest): Promise<HostedStandbyClaimResult>;
  ensureReadyStandby(input: {
    releaseId: string;
    region: HostedRunnerRegion;
  }): Promise<{ accepted: true }>;
  reportStandbySlotStopped(input: {
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
  }): Promise<void>;
  readStandbyCoordinatorState?(): Promise<HostedStandbyCoordinatorState>;
}

export interface HostedStandbyNamespaceLocationOptions {
  locationHint?: typeof HOSTED_STANDBY_LOCATION_HINT;
}

export interface HostedStandbyCoordinatorNamespaceLike {
  getByName(
    name: string,
    options?: HostedStandbyNamespaceLocationOptions,
  ): HostedStandbyCoordinatorStubLike;
}

export interface HostedRunnerSlotBoundResult {
  bound: true;
  claimId: string;
  releaseId: string;
  region: HostedRunnerRegion;
  slotName: string;
  userId: string;
}

export type HostedRunnerSlotBindAndReadyResult =
  | {
      stage: "ready";
      binding: HostedRunnerSlotBoundResult;
      readiness: Extract<RunnerContainerEnsureReadyForProcessingResult, { kind: "ready" }>;
    }
  | {
      stage: "readiness_cleanup_unsettled";
      binding: HostedRunnerSlotBoundResult;
    }
  | {
      stage: "readiness_failed";
      binding: HostedRunnerSlotBoundResult;
      errorMessage: string;
    };

export type HostedRunnerSlotBindReadyAndStartResult =
  | HostedRunnerSlotBindAndReadyResult
  | {
      accepted: true;
      binding: HostedRunnerSlotBoundResult;
      readiness: Extract<RunnerContainerEnsureReadyForProcessingResult, { kind: "ready" }>;
      stage: "started";
    };

export interface HostedRunnerSlotLifecycle {
  bindAndEnsureReadyForProcessing?(input: {
    claimId: string;
    orchestrationAttemptId: string;
    processingMode?: HostedWorkspaceInvocationProcessingMode | null;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    timeoutMs: number;
    userId: string;
  }): Promise<HostedRunnerSlotBindAndReadyResult>;
  bindStandbySlot(input: {
    claimId: string;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  }): Promise<HostedRunnerSlotBoundResult>;
  prepareStandbySlot(input: {
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    timeoutMs: number;
    /** Observe an existing ready process without starting it or blocking binding. */
    recheck?: true;
  }): Promise<{
    prepared: true;
    /** Additive attestation; older Workers may omit it. Deploy smoke requires it. */
    runnerImage?: { bundleFingerprint: string; sourceFingerprint: string; clinicalNoticeRevision?: number };
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
  }>;
  readStandbySlotCoordinatorState(): Promise<HostedStandbySlotCoordinatorState>;
  readStandbySlotBinding(): Promise<HostedStandbySlotBinding>;
  /** Proves exact warm retention or settles the existing one-way retirement. */
  resolveRetainedStandbySlot(input: {
    currentReleaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  }): Promise<HostedStandbySlotBinding>;
  retireStandbySlot(input: {
    claimId?: string;
    /** Exact member stop, including a reserved target whose bind never arrived. */
    target?: { slotName: string; userId: string };
  }): Promise<{ retired: true }>;
}

export type HostedStandbyRunnerContainerStubLike =
  HostedExecutionContainerStubLike & HostedRunnerSlotLifecycle;

/** Keep calls on the original RPC receiver; never cast a namespace to another class. */
export function hasHostedRunnerSlotLifecycle(
  container: HostedExecutionContainerStubLike,
): container is HostedStandbyRunnerContainerStubLike {
  return typeof container.bindStandbySlot === "function"
    && typeof container.prepareStandbySlot === "function"
    && typeof container.readStandbySlotBinding === "function"
    && typeof container.readStandbySlotCoordinatorState === "function"
    && typeof container.resolveRetainedStandbySlot === "function"
    && typeof container.retireStandbySlot === "function";
}

export function requireHostedRunnerSlotLifecycle(
  container: HostedExecutionContainerStubLike,
): HostedRunnerSlotLifecycle {
  if (!hasHostedRunnerSlotLifecycle(container)) {
    throw new Error("Hosted runner slot lifecycle RPC is unavailable.");
  }
  return container;
}

export interface HostedStandbySlotCoordinatorState {
  coordinatorOwned: boolean;
  releaseId: string;
  slotName: string;
  state: HostedStandbySlotBinding["state"];
}

export interface HostedStandbyRunnerContainerNamespaceLike {
  get?(id: unknown): HostedStandbyRunnerContainerStubLike;
  idFromString?(id: string): unknown;
  getByName(
    name: string,
    options?: HostedStandbyNamespaceLocationOptions,
  ): HostedStandbyRunnerContainerStubLike;
}

export type HostedStandbySlotBinding =
  | {
      claimId: null;
      releaseId: string;
      region: HostedRunnerRegion;
      slotName: string;
      state: "unbound";
      userId: null;
    }
  | {
      claimId: string;
      releaseId: string;
      region: HostedRunnerRegion;
      slotName: string;
      state: "bound";
      userId: string;
    }
  | {
      claimId: string | null;
      releaseId: string;
      region: HostedRunnerRegion;
      slotName: string;
      state: "retiring";
      userId: string | null;
    }
  | {
      claimId: null;
      releaseId: string;
      region: HostedRunnerRegion;
      slotName: string;
      state: "retired";
      userId: null;
    };

export function readHostedStandbyMode(
  source: Readonly<Record<string, unknown>>,
): HostedStandbyMode {
  const raw = source.HOSTED_EXECUTION_STANDBY_MODE;
  if (raw === undefined || raw === null || raw === "" || raw === "off") {
    return "off";
  }
  if (raw === "shadow" || raw === "allocate") {
    return raw;
  }
  throw new TypeError(
    "HOSTED_EXECUTION_STANDBY_MODE must be off, shadow, or allocate.",
  );
}

export function readHostedStandbyTarget(
  source: Readonly<Record<string, unknown>>,
): number {
  const raw = source.HOSTED_EXECUTION_STANDBY_TARGET;
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return 2;
  }
  const value = typeof raw === "string" && /^\d+$/u.test(raw.trim())
    ? Number(raw.trim())
    : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 32) {
    throw new TypeError("HOSTED_EXECUTION_STANDBY_TARGET must be an integer from 0 to 32.");
  }
  return value;
}

export function isHostedStandbyQuietWindow(nowMs = Date.now()): boolean {
  const hour = Number(readHostedStandbyQuietHourFormatter().format(nowMs)) % 24;
  return hour >= HOSTED_STANDBY_QUIET_START_HOUR && hour < HOSTED_STANDBY_QUIET_END_HOUR;
}

export function resolveHostedStandbyEffectiveTarget(
  source: Readonly<Record<string, unknown>>,
  nowMs = Date.now(),
): number {
  const mode = readHostedStandbyMode(source);
  const target = readHostedStandbyTarget(source);
  if (mode === "off" || target === 0 || isHostedStandbyQuietWindow(nowMs)) {
    return 0;
  }
  return target;
}

export function readHostedStandbyReleaseId(
  source: Readonly<Record<string, unknown>>,
): string | null {
  const configuredReleaseId = readHostedRunnerActiveReleaseId(source);
  if (configuredReleaseId) return configuredReleaseId;
  const metadata = source.CF_VERSION_METADATA;
  const releaseId = typeof metadata === "object" && metadata !== null && "id" in metadata
    ? metadata.id : undefined;
  return typeof releaseId === "string" && isHostedStandbyReleaseId(releaseId)
    ? releaseId
    : null;
}

/**
 * Unversioned local runtimes still allocate one-time-bound opaque slots. A bad
 * deployed version is an error, not permission to reuse a member-derived name.
 */
export function resolveHostedRunnerReleaseId(
  source: Readonly<Record<string, unknown>>,
): string {
  if (!readHostedRunnerActiveReleaseId(source)
    && (source.CF_VERSION_METADATA === undefined || source.CF_VERSION_METADATA === null)) {
    return "local";
  }
  const releaseId = readHostedStandbyReleaseId(source);
  if (!releaseId) {
    throw new TypeError("Hosted runner release metadata is invalid.");
  }
  return releaseId;
}

/** The selection for new work does not invalidate an exactly bound warm session. */
export function isSupportedHostedRunnerRelease(
  source: Readonly<Record<string, unknown>>,
  releaseId: string,
): boolean {
  const deployment = readHostedRunnerDeployment(source);
  return deployment
    ? releaseId === deployment.active.id || releaseId === deployment.previous?.id
    : releaseId === resolveHostedRunnerReleaseId(source);
}

export function resolveHostedStandbyCoordinatorName(input: {
  releaseId: string;
  region: HostedRunnerRegion;
}): string {
  if (input.region !== HOSTED_RUNNER_REGION && input.region !== HOSTED_STANDBY_REGION) {
    throw new TypeError("Hosted runner coordinator region is invalid.");
  }
  return `standby-coordinator--v-${requireReleaseId(input.releaseId)}--r-${input.region.toLowerCase()}`;
}

export function createHostedRunnerSlotName(releaseId: string): string {
  return createHostedSlotName("runner", releaseId);
}

export function createHostedStandbySlotName(releaseId: string): string {
  return createHostedSlotName("standby", releaseId);
}

function createHostedSlotName(prefix: "runner" | "standby", releaseId: string): string {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("Hosted standby slot generation requires Web Crypto.");
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const randomId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}--v-${requireReleaseId(releaseId)}--${randomId}`;
}

export function createHostedStandbyClaimId(): string {
  if (typeof crypto === "undefined" || typeof crypto.randomUUID !== "function") {
    throw new Error("Hosted standby claim generation requires Web Crypto.");
  }
  return `standby-claim-${crypto.randomUUID()}`;
}


export function isHostedStandbySlotName(value: unknown): boolean {
  return typeof value === "string"
    && /^standby--v-[A-Za-z0-9_-]{1,128}--[a-f0-9]{32}$/u.test(value);
}

export function readHostedStandbySlotReleaseId(value: string): string | null {
  const match = /^standby--v-([A-Za-z0-9_-]{1,128})--[a-f0-9]{32}$/u.exec(value);
  return match?.[1] ?? null;
}

export function isHostedRunnerSlotName(value: unknown): boolean {
  return typeof value === "string"
    && /^runner(?:-small)?--v-[A-Za-z0-9_-]{1,128}--[a-f0-9]{32}$/u.test(value);
}

export function isHostedSmallRunnerSlotName(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("runner-small--v-") && isHostedRunnerSlotName(value);
}

export function readHostedRunnerSlotReleaseId(value: string): string | null {
  const match = /^runner(?:-small)?--v-([A-Za-z0-9_-]{1,128})--[a-f0-9]{32}$/u.exec(value);
  return match?.[1] ?? null;
}

/** Both generations are opaque ownership targets, but never interchangeable namespaces. */
export function isHostedRunnerTargetName(value: unknown): boolean {
  return isHostedRunnerSlotName(value) || isHostedStandbySlotName(value);
}

export function readHostedRunnerTargetIdentity(slotName: string): {
  releaseId: string;
  region: HostedRunnerRegion;
} | null {
  const releaseId = readHostedRunnerSlotReleaseId(slotName);
  if (releaseId !== null) {
    return { releaseId, region: HOSTED_RUNNER_REGION };
  }
  const legacyReleaseId = readHostedStandbySlotReleaseId(slotName);
  return legacyReleaseId === null
    ? null
    : { releaseId: legacyReleaseId, region: HOSTED_STANDBY_REGION };
}

export function hostedRunnerSlotBindingMatchesTarget(
  binding: unknown,
  slotName: string,
): binding is HostedStandbySlotBinding {
  const identity = readHostedRunnerTargetIdentity(slotName);
  if (identity === null || !isRunnerBindingRecord(binding)) return false;
  const hasOwner = isHostedStandbyClaimId(binding.claimId)
    && typeof binding.userId === "string"
    && binding.userId.length > 0 && binding.userId.length <= 256
    && binding.userId.trim() === binding.userId;
  const noOwner = binding.claimId === null && binding.userId === null;
  const validState = binding.state === "bound" ? hasOwner
    : binding.state === "retiring" ? hasOwner || noOwner
    : (binding.state === "unbound" || binding.state === "retired") && noOwner;
  return validState
    && binding.slotName === slotName
    && binding.releaseId === identity.releaseId
    && binding.region === identity.region;
}

function isRunnerBindingRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every caller resolves persisted targets from the complete namespace environment. */
export function createHostedRunnerContainerNamespaceRouter<T>(input: {
  RUNNER_CONTAINER?: { getByName?(name: string, options?: HostedStandbyNamespaceLocationOptions): T } | null;
  NEXT_RUNNER_CONTAINER?: { getByName?(name: string, options?: HostedStandbyNamespaceLocationOptions): T } | null;
  SMALL_RUNNER_CONTAINER?: { getByName?(name: string, options?: HostedStandbyNamespaceLocationOptions): T } | null;
  STANDBY_RUNNER_CONTAINER?: { getByName?(name: string, options?: HostedStandbyNamespaceLocationOptions): T } | null;
}): { getByName(name: string): T } | null {
  const runner = input.RUNNER_CONTAINER;
  if (!runner?.getByName) {
    return null;
  }

  const primary = runner.getByName.bind(runner);
  const locationOptions: HostedStandbyNamespaceLocationOptions = {
    locationHint: HOSTED_STANDBY_LOCATION_HINT,
  };
  return {
    getByName(name: string) {
      if (isHostedSmallRunnerSlotName(name)) {
        if (!input.SMALL_RUNNER_CONTAINER?.getByName) throw new Error("Hosted small runner container binding is unavailable.");
        return input.SMALL_RUNNER_CONTAINER.getByName(name, locationOptions);
      }
      if (readHostedRunnerBankFromName(name) === "next") {
        if (!input.NEXT_RUNNER_CONTAINER?.getByName) throw new Error("Hosted next runner container binding is unavailable.");
        return input.NEXT_RUNNER_CONTAINER.getByName(name, locationOptions);
      }
      if (isHostedStandbySlotName(name)) {
        if (!input.STANDBY_RUNNER_CONTAINER?.getByName) {
          throw new Error("Hosted standby runner container binding is unavailable.");
        }
        return input.STANDBY_RUNNER_CONTAINER.getByName(name, locationOptions);
      }
      return isHostedRunnerSlotName(name)
        ? primary(name, locationOptions)
        : primary(name);
    },
  };
}

function isHostedStandbyReleaseId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function requireReleaseId(value: string): string {
  if (!isHostedStandbyReleaseId(value)) {
    throw new TypeError("Hosted standby release id is invalid.");
  }
  return value;
}

import { ContractValidationError } from "@murphai/contracts/validation-error";
import { hostedRunnerReleaseImageMatches, readHostedRunnerDeployment, readHostedRunnerBankFromName } from "../hosted-runner-release.ts";
import { DurableObject } from "cloudflare:workers";
import {
  deriveHostedExecutionErrorCode,
  emitHostedExecutionStructuredLog,
  readHostedExecutionSafeErrorName,
} from "@murphai/hosted-execution";

import {
  HOSTED_RUNNER_REGION,
  HOSTED_STANDBY_LOCATION_HINT,
  HOSTED_STANDBY_ORPHAN_GRACE_MS,
  HOSTED_STANDBY_READY_TIMEOUT_MS,
  HOSTED_STANDBY_REGION,
  HOSTED_STANDBY_RETRY_MS,
  createHostedRunnerSlotName,
  isHostedRunnerSlotName,
  isHostedStandbyClaimId,
  isHostedStandbySlotName,
  readHostedRunnerSlotReleaseId,
  readHostedStandbyMode,
  readHostedStandbyReleaseId,
  readHostedStandbySlotReleaseId,
  resolveHostedStandbyEffectiveTarget,
  type HostedStandbyClaimRequest,
  type HostedStandbyClaimResult,
  type HostedStandbyCoordinatorState,
  type HostedStandbyRunnerContainerNamespaceLike,
} from "../standby-runner-contract.js";
import type {
  DurableObjectSqlStorageLike,
  DurableObjectSqlValue,
  DurableObjectStateLike,
} from "../user-runner/types.js";
import type { WorkerAnalyticsEngineDatasetLike } from "../worker-contracts.js";

const STANDBY_READY_REPROBE_MS = 60_000;
const STANDBY_CONTROL_RPC_TIMEOUT_MS = 1_000;
const STANDBY_CLEANUP_BATCH_SIZE = 4;
const STANDBY_PARALLELISM = 2;

export const HOSTED_STANDBY_INVENTORY_ANALYTICS_SCHEMA =
  "murph.hosted-standby-inventory.v1";

type Region = HostedStandbyCoordinatorState["region"];

interface StandbyCoordinatorEnvironment extends Readonly<Record<string, unknown>> {
  HOSTED_STANDBY_ANALYTICS?: WorkerAnalyticsEngineDatasetLike;
  RUNNER_CONTAINER?: HostedStandbyRunnerContainerNamespaceLike;
  NEXT_RUNNER_CONTAINER?: HostedStandbyRunnerContainerNamespaceLike;
  STANDBY_RUNNER_CONTAINER?: HostedStandbyRunnerContainerNamespaceLike;
}

interface StandbyCoordinatorMetaRow extends Record<string, DurableObjectSqlValue> {
  region: string;
  release_id: string;
}

interface StandbySlotRow extends Record<string, DurableObjectSqlValue> {
  slot_name: string;
  phase: "ready" | "provisioning" | "draining";
  check_at_ms: number;
}

interface StandbyClaimRow extends Record<string, DurableObjectSqlValue> {
  claim_id: string;
  slot_name: string;
}

type CleanupTarget = { slotName: string; claimId?: string };
type PreparationKind = "refill" | "reproof" | "resume";

export class StandbyRunnerCoordinatorDurableObject extends DurableObject {
  private readonly fillWork = new Set<Promise<void>>();
  private cleanupWork: Promise<void> | null = null;
  private fillRequested = false;
  private cleanupRequested = false;
  // Invocation-local exclusion only; SQLite retains every intent across resets.
  private readonly preparing = new Set<string>();
  private readonly store: StandbyRunnerCoordinatorStore;
  private readonly transactionSync: <T>(callback: () => T) => T;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly environment: StandbyCoordinatorEnvironment,
  ) {
    super(state as never, environment as never);
    const { sql, transactionSync } = state.storage;
    if (!sql || !transactionSync) {
      throw new Error("Hosted standby coordinator requires SQLite Durable Object storage.");
    }
    this.transactionSync = transactionSync.bind(state.storage);
    this.store = this.transactionSync(() => new StandbyRunnerCoordinatorStore(sql));
  }

  claimReadyStandby(input: HostedStandbyClaimRequest): HostedStandbyClaimResult {
    requireReleaseAndRegion(input);
    if (!isHostedStandbyClaimId(input.claimId)) {
      throw new ContractValidationError("Hosted standby claim id is invalid.");
    }
    if (!Number.isSafeInteger(input.deadlineAtEpochMs) || input.deadlineAtEpochMs <= 0) {
      throw new ContractValidationError("Hosted standby claim deadline is invalid.");
    }
    const startedAtMs = Date.now();
    let replayed = false;
    let before = { provisioning: 0, ready: 0 };
    const result = this.transactionSync((): HostedStandbyClaimResult => {
      this.store.initialize(input);
      before = this.store.countInventory();
      // A replay is the original handoff, not another allocation. Preserve it
      // even when its deadline, mode or release has subsequently changed.
      const replay = this.store.readClaim(input.claimId);
      if (replay) {
        replayed = true;
        return { outcome: "claimed", slotName: replay.slot_name };
      }
      if (readHostedStandbyMode(this.environment) !== "allocate") {
        return { outcome: "disabled" };
      }
      if (input.region !== HOSTED_RUNNER_REGION
        || input.releaseId !== readHostedStandbyReleaseId(this.environment)) {
        return { outcome: "stale_release" };
      }
      if (input.deadlineAtEpochMs <= Date.now()) return { outcome: "deadline_expired" };
      this.rebalance();
      const slotName = this.store.claimReadySlot(input.claimId, Date.now());
      return slotName ? { outcome: "claimed", slotName } : { outcome: "no_ready_slot" };
    });
    const elapsedMs = Math.max(0, Date.now() - startedAtMs);
    emitHostedExecutionStructuredLog({
      component: "cloudflare.standby",
      eventId: input.claimId,
      details: {
        standbyClaimHandlerElapsedMs: elapsedMs,
        standbyClaimProvisioningBefore: before.provisioning,
        standbyClaimReadyBefore: before.ready,
        standbyClaimRemainingBudgetMs: Math.max(0, input.deadlineAtEpochMs - startedAtMs),
        standbyClaimReplayed: replayed,
        standbyClaimRpcOutcome: result.outcome,
      },
      message: "Hosted standby coordinator answered a claim.",
      phase: "runtime.starting",
    });
    this.recordInventoryEvent({
      detail: replayed ? "replayed" : result.outcome,
      durationMs: elapsedMs,
      event: "claim",
      inventory: () => before,
      outcome: "",
    });
    this.startFill();
    this.startCleanup();
    return result;
  }

  ensureReadyStandby(input: { releaseId: string; region: Region }): { accepted: true } {
    requireReleaseAndRegion(input);
    this.transactionSync(() => {
      this.store.initialize(input);
      this.rebalance();
    });
    this.startFill();
    this.startCleanup();
    return { accepted: true };
  }

  readStandbyCoordinatorState(): HostedStandbyCoordinatorState {
    return this.store.readState();
  }

  reportStandbySlotStopped(input: { releaseId: string; region: Region; slotName: string }): void {
    requireReleaseAndRegion(input);
    const accepted = this.transactionSync(() => {
      this.store.initialize(input);
      // A claim removes inventory atomically; its handoff is never ours to drain.
      if (!this.store.isInventoryPhase(input.slotName, "ready")) return false;
      this.store.rememberDrain(input.slotName, Date.now());
      return true;
    });
    if (!accepted) return;
    this.recordInventoryEvent({
      detail: "stopped",
      durationMs: 0,
      event: "loss",
      inventory: () => this.store.countInventory(),
      outcome: "",
    });
    this.startFill();
    this.startCleanup();
  }

  async alarm(): Promise<void> {
    await Promise.all([this.startFill(), this.startCleanup()]);
  }

  private currentReleaseId(ownReleaseId: string | null): string | null {
    const deployment = readHostedRunnerDeployment(this.environment);
    if (deployment?.candidate?.id === ownReleaseId) return ownReleaseId;
    return readHostedStandbyReleaseId(this.environment);
  }

  protected effectiveConfiguredTarget(environment: StandbyCoordinatorEnvironment): number {
    return resolveHostedStandbyEffectiveTarget(environment, Date.now());
  }

  private desiredTarget(): number {
    const target = this.effectiveConfiguredTarget(this.environment);
    const state = this.store.readState();
    return state.releaseId !== null && state.region === HOSTED_RUNNER_REGION
      && state.releaseId === this.currentReleaseId(state.releaseId) ? target : 0;
  }

  private rebalance(): void {
    this.store.drainSurplus(this.desiredTarget(), Date.now());
  }

  // Independent, coalesced lanes: a slow cleanup batch cannot hold up a claim's
  // refill. Preparation lanes and the cleanup dirty bit bound overlapping work.
  private startFill(): Promise<void> {
    this.fillRequested = this.fillWork.size === STANDBY_PARALLELISM;
    // Each trigger can occupy a free lane while earlier preparations are pending.
    // SQLite owns reservations; this set only bounds this invocation's I/O.
    for (let lane = this.fillWork.size; lane < STANDBY_PARALLELISM; lane += 1) {
      const work = Promise.resolve().then(() => this.fillInventory()).catch(async () => {
        await this.state.storage.setAlarm(Date.now() + HOSTED_STANDBY_RETRY_MS);
      }).finally(() => {
        this.fillWork.delete(work);
        if (this.fillRequested) this.startFill();
      });
      this.fillWork.add(work);
    }
    const pending = Promise.all([...this.fillWork]).then(() => undefined);
    this.state.waitUntil(pending);
    return pending;
  }

  private startCleanup(): Promise<void> {
    this.cleanupRequested = true;
    if (this.cleanupWork) return this.cleanupWork;
    this.cleanupWork = Promise.resolve().then(async () => {
      do {
        this.cleanupRequested = false;
        await this.cleanupInventory();
      } while (this.cleanupRequested);
    }).catch(async () => {
      await this.state.storage.setAlarm(Date.now() + HOSTED_STANDBY_RETRY_MS);
    }).finally(() => {
      this.cleanupWork = null;
      if (this.cleanupRequested) this.startCleanup();
    });
    this.state.waitUntil(this.cleanupWork);
    return this.cleanupWork;
  }

  private async fillInventory(): Promise<void> {
    // Bound attempts even when every preparation fails. A later alarm retries.
    let remaining = Math.max(STANDBY_PARALLELISM, this.desiredTarget());
    let reprobed = false;
    while (remaining > 0) {
      const reservation = this.transactionSync(() => {
        this.rebalance();
        const target = this.desiredTarget();
        const state = this.store.readState();
        if (!target || !state.releaseId) return null;
        const pending = this.store.readInventory().find((row) =>
          row.phase === "provisioning" && row.check_at_ms <= Date.now()
          && !this.preparing.has(row.slot_name));
        if (pending) {
          return { kind: "resume" as const, slotName: pending.slot_name, fresh: false };
        }
        if (state.readySlotNames.length + state.provisioningSlotNames.length < target) {
          const slotName = createHostedRunnerSlotName(state.releaseId);
          this.store.insertProvisioning(slotName);
          return { kind: "refill" as const, slotName, fresh: true };
        }
        if (!reprobed && state.provisioningSlotNames.length === 0) {
          const slotName = this.store.beginReproof(Date.now(), target, this.preparing);
          if (slotName) {
            reprobed = true;
            return { kind: "reproof" as const, slotName, fresh: false };
          }
        }
        return null;
      });
      if (!reservation) break;
      remaining -= 1;
      this.preparing.add(reservation.slotName);
      try {
        // Persist both the exact intent and its recovery alarm BEFORE even
        // obtaining the external stub. A reset never substitutes a new name.
        await this.scheduleRecovery();
        this.transactionSync(() => this.rebalance());
        if (!this.store.isInventoryPhase(reservation.slotName, reservation.kind === "reproof" ? "ready" : "provisioning")) {
          // This invocation alone knows a fresh intent never left the owner.
          if (reservation.fresh) this.store.forgetSlot(reservation.slotName);
          continue;
        }
        // A failed recheck has already drained its slot; let this bounded lane
        // reserve the replacement. Failed fresh preparations keep their backoff.
        if (!await this.prepareSlot(reservation.slotName, reservation.kind)
          && reservation.kind !== "reproof") break;
      } finally {
        this.preparing.delete(reservation.slotName);
        this.store.makeDrainDue(reservation.slotName, Date.now());
        this.startCleanup();
      }
    }
    await this.scheduleRecovery();
  }

  private async prepareSlot(slotName: string, kind: PreparationKind): Promise<boolean> {
    const releaseId = readHostedRunnerSlotReleaseId(slotName);
    if (!releaseId) throw new Error("Hosted runner slot identity is invalid.");
    const startedAtMs = Date.now();
    try {
      const proof = await withRpcDeadline(
        () => this.slot(slotName).prepareStandbySlot({
          releaseId, region: HOSTED_RUNNER_REGION, slotName,
          timeoutMs: HOSTED_STANDBY_READY_TIMEOUT_MS,
          ...(kind === "reproof" ? { recheck: true as const } : {}),
        }),
        HOSTED_STANDBY_READY_TIMEOUT_MS,
        () => {
          if (kind === "reproof") return; // Read-only late checks own no cleanup.
          // Timeout is not cancellation. A late completion must still have an
          // exact cleanup target, even if an earlier retirement already settled.
          this.transactionSync(() => this.store.rememberDrain(slotName, Date.now()));
          this.startCleanup();
        },
      );
      if (proof.slotName !== slotName || proof.releaseId !== releaseId
        || proof.region !== HOSTED_RUNNER_REGION || proof.prepared !== true
        || !proof.runnerImage) {
        throw new Error("Hosted standby preparation proof is invalid.");
      }
      if (!hostedRunnerReleaseImageMatches(
        this.environment, releaseId, proof.runnerImage.bundleFingerprint, proof.runnerImage.sourceFingerprint,
      )) {
        throw new Error("Hosted standby preparation proof failed runner_image_fingerprints.");
      }
      if (kind === "reproof" && !this.store.isInventoryPhase(slotName, "ready")) return true;
      this.transactionSync(() => {
        this.rebalance();
        this.store.finishPreparation(slotName, Date.now(), this.desiredTarget());
      });
      this.recordPreparation(kind, "ready", startedAtMs);
      return true;
    } catch (error) {
      if (kind === "reproof" && !this.store.isInventoryPhase(slotName, "ready")) return true;
      this.transactionSync(() => this.store.rememberDrain(slotName, Date.now()));
      this.recordPreparation(kind, "failed", startedAtMs);
      const durationMs = Math.max(0, Date.now() - startedAtMs);
      const errorCode = deriveHostedExecutionErrorCode(error);
      const failureReason = classifyStandbyPreparationFailureReason(error, errorCode);
      const expectedDeployRecycle = kind === "reproof"
        && (failureReason === "stale_release" || failureReason === "image_mismatch");
      emitHostedExecutionStructuredLog({
        component: "cloudflare.standby",
        details: {
          durationMs,
          errorCode,
          errorName: readHostedExecutionSafeErrorName(error),
          standbyFailureReason: failureReason,
          standbyPreparationKind: kind,
        },
        level: expectedDeployRecycle ? "info" : "warn",
        message: expectedDeployRecycle
          ? "Hosted standby slot recycled after release or image update."
          : "Hosted standby provisioning failed.",
        phase: expectedDeployRecycle ? "container.ready" : "failed",
      });
      return false;
    }
  }

  private recordPreparation(
    kind: PreparationKind,
    outcome: "failed" | "ready",
    startedAtMs: number,
  ): void {
    this.recordInventoryEvent({
      detail: kind,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      event: "prepare",
      inventory: () => this.store.countInventory(),
      outcome,
    });
  }

  // One identifier-free point per claim, preparation or accepted loss. Claim
  // inventory is read before selection; other inventory after the transition.
  private recordInventoryEvent(input: {
    detail: string;
    durationMs: number;
    event: "claim" | "prepare" | "loss";
    inventory: () => { provisioning: number; ready: number };
    outcome: string;
  }): void {
    const analytics = this.environment.HOSTED_STANDBY_ANALYTICS;
    if (!analytics) return;
    try {
      const inventory = input.inventory();
      analytics.writeDataPoint({
        indexes: [input.event],
        blobs: [HOSTED_STANDBY_INVENTORY_ANALYTICS_SCHEMA, input.event, input.detail, input.outcome],
        doubles: [
          1,
          inventory.ready,
          inventory.provisioning,
          this.desiredTarget(),
          input.durationMs,
        ],
      });
    } catch {
      // Best-effort telemetry must never alter claims or inventory.
    }
  }

  private async cleanupInventory(): Promise<void> {
    const targets = this.transactionSync(() => {
      this.rebalance();
      return this.store.takeCleanupBatch(Date.now(), this.preparing);
    });
    if (targets.length) {
      await this.scheduleRecovery();
      let next = 0;
      await Promise.all(Array.from({ length: STANDBY_PARALLELISM }, async () => {
        while (next < targets.length) {
          const target = targets[next++];
          if (target && await this.retireIfOwned(target.slotName)) {
            this.transactionSync(() => {
              if (target.claimId) this.store.deleteClaim(target.claimId);
              else this.store.forgetSlot(target.slotName);
            });
          }
        }
      }));
    }
    await this.scheduleRecovery();
  }

  private slot(slotName: string) {
    if (isHostedStandbySlotName(slotName)) {
      const namespace = this.environment.STANDBY_RUNNER_CONTAINER;
      if (!namespace) throw new Error("Legacy standby cleanup binding is unavailable.");
      return namespace.getByName(slotName, { locationHint: HOSTED_STANDBY_LOCATION_HINT });
    }
    const namespace = readHostedRunnerBankFromName(slotName) === "next"
      ? this.environment.NEXT_RUNNER_CONTAINER : this.environment.RUNNER_CONTAINER;
    if (!isHostedRunnerSlotName(slotName) || !namespace) {
      throw new Error("Hosted runner container binding is unavailable.");
    }
    return namespace.getByName(slotName, { locationHint: HOSTED_STANDBY_LOCATION_HINT });
  }

  private async retireIfOwned(slotName: string): Promise<boolean> {
    try {
      const slot = this.slot(slotName);
      const binding = await withRpcDeadline(
        () => slot.readStandbySlotCoordinatorState(), STANDBY_CONTROL_RPC_TIMEOUT_MS,
      );
      const releaseId = readHostedRunnerSlotReleaseId(slotName)
        ?? readHostedStandbySlotReleaseId(slotName);
      if (binding.slotName !== slotName || binding.releaseId !== releaseId) return false;
      if (binding.state === "bound" || binding.state === "retired"
        || (binding.state === "retiring" && binding.coordinatorOwned === false)) return true;
      if (binding.coordinatorOwned !== true
        || (binding.state !== "unbound" && binding.state !== "retiring")) return false;
      // No claim authority: the slot's binding fence rejects a racing bind.
      const retirement = await withRpcDeadline(
        () => slot.retireStandbySlot({}), STANDBY_CONTROL_RPC_TIMEOUT_MS,
      );
      return retirement.retired === true;
    } catch {
      // Unknown/timeout is not retirement proof. Keep the exact durable fact.
      return false;
    }
  }

  private async scheduleRecovery(): Promise<void> {
    const target = this.desiredTarget();
    if (!target && !this.store.hasWork()) return;
    const state = this.store.readState();
    const nextProof = target && state.provisioningSlotNames.length === 0
      ? this.store.nextProofAt() : null;
    const delay = nextProof === null ? HOSTED_STANDBY_RETRY_MS
      : Math.min(HOSTED_STANDBY_RETRY_MS, Math.max(1_000, nextProof - Date.now()));
    await this.state.storage.setAlarm(Date.now() + delay);
  }
}

class StandbyRunnerCoordinatorStore {
  constructor(private readonly sql: DurableObjectSqlStorageLike) {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS standby_coordinator_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      release_id TEXT NOT NULL, region TEXT NOT NULL,
      ready_slot_name TEXT, provisioning_slot_name TEXT
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS standby_claim_tombstone (
      claim_id TEXT PRIMARY KEY, slot_name TEXT NOT NULL, claimed_at_ms INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS standby_coordinator_slot (
      slot_name TEXT PRIMARY KEY,
      phase TEXT NOT NULL CHECK (phase IN ('ready', 'provisioning', 'draining')),
      check_at_ms INTEGER NOT NULL
    )`);
    // One additive migration, in the owner's transaction. Old singleton names
    // are cleanup-only, never GLOBAL inventory. Clearing them makes replay safe.
    for (const column of ["ready_slot_name", "provisioning_slot_name"]) {
      this.sql.exec(`INSERT OR IGNORE INTO standby_coordinator_slot
        (slot_name, phase, check_at_ms)
        SELECT ${column}, 'draining', 0 FROM standby_coordinator_meta
        WHERE ${column} IS NOT NULL`);
    }
    this.sql.exec(`UPDATE standby_coordinator_meta
      SET ready_slot_name = NULL, provisioning_slot_name = NULL WHERE singleton = 1`);
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(standby_claim_tombstone)").toArray();
    if (!columns.some((column) => column.name === "check_at_ms")) {
      this.sql.exec("ALTER TABLE standby_claim_tombstone ADD COLUMN check_at_ms INTEGER NOT NULL DEFAULT 0");
      this.sql.exec("UPDATE standby_claim_tombstone SET check_at_ms = claimed_at_ms + ?", HOSTED_STANDBY_ORPHAN_GRACE_MS);
    }
    this.sql.exec(`CREATE INDEX IF NOT EXISTS standby_slot_check
      ON standby_coordinator_slot (phase, check_at_ms, slot_name)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS standby_claim_check
      ON standby_claim_tombstone (check_at_ms, claim_id)`);
  }

  initialize(input: { releaseId: string; region: Region }): void {
    const existing = this.selectMeta();
    if (existing) {
      if (existing.release_id !== input.releaseId || existing.region !== input.region) {
        throw new Error("Hosted standby coordinator identity is immutable.");
      }
    } else {
      this.sql.exec(`INSERT INTO standby_coordinator_meta
        (singleton, release_id, region) VALUES (1, ?, ?)`, input.releaseId, input.region);
    }
  }

  readState(): HostedStandbyCoordinatorState {
    const row = this.selectMeta();
    const region = row?.region ?? HOSTED_RUNNER_REGION;
    if (region !== HOSTED_RUNNER_REGION && region !== HOSTED_STANDBY_REGION) {
      throw new Error("Hosted standby coordinator region is invalid.");
    }
    const inventory = this.readInventory();
    return {
      readySlotNames: inventory.filter((slot) => slot.phase === "ready").map((slot) => slot.slot_name),
      provisioningSlotNames: inventory.filter((slot) => slot.phase === "provisioning").map((slot) => slot.slot_name),
      releaseId: row?.release_id ?? null,
      region,
    };
  }

  countInventory(): { provisioning: number; ready: number } {
    const row = this.sql.exec<{ provisioning: number; ready: number }>(`SELECT
      COALESCE(SUM(phase = 'ready'), 0) AS ready,
      COALESCE(SUM(phase = 'provisioning'), 0) AS provisioning
      FROM standby_coordinator_slot`).toArray()[0];
    return { provisioning: Number(row?.provisioning ?? 0), ready: Number(row?.ready ?? 0) };
  }

  readInventory(): StandbySlotRow[] {
    return this.sql.exec<StandbySlotRow>(`SELECT slot_name, phase, check_at_ms
      FROM standby_coordinator_slot WHERE phase IN ('ready', 'provisioning')
      ORDER BY phase DESC, check_at_ms, slot_name`).toArray();
  }

  drainSurplus(target: number, now: number): void {
    // Keep ready slots ahead of unfinished preparations when reducing target.
    for (const row of this.readInventory().slice(target)) this.rememberDrain(row.slot_name, now);
  }

  insertProvisioning(slotName: string): void {
    this.sql.exec(`INSERT INTO standby_coordinator_slot (slot_name, phase, check_at_ms)
      VALUES (?, 'provisioning', 0)`, slotName);
  }

  isInventoryPhase(slotName: string, phase: "ready" | "provisioning"): boolean {
    return this.sql.exec<{ phase: string }>(
      "SELECT phase FROM standby_coordinator_slot WHERE slot_name = ?", slotName,
    ).toArray()[0]?.phase === phase;
  }

  beginReproof(now: number, target: number, preparing: ReadonlySet<string>): string | null {
    const row = this.sql.exec<StandbySlotRow>(`SELECT slot_name, phase, check_at_ms
      FROM standby_coordinator_slot WHERE phase = 'ready' AND check_at_ms <= ?
      ORDER BY check_at_ms, slot_name`, now).toArray().find((slot) => !preparing.has(slot.slot_name));
    if (!row) return null;
    this.sql.exec("UPDATE standby_coordinator_slot SET check_at_ms = ? WHERE slot_name = ?",
      now + STANDBY_READY_REPROBE_MS, row.slot_name);
    // Stagger even after downtime made several proofs overdue. Only one ready
    // slot is checked at a time; every healthy slot remains claimable.
    this.sql.exec(`UPDATE standby_coordinator_slot SET check_at_ms = MAX(check_at_ms, ?)
      WHERE phase = 'ready'`, now + Math.ceil(STANDBY_READY_REPROBE_MS / target));
    return row.slot_name;
  }

  finishPreparation(slotName: string, now: number, target: number): void {
    if (!target) return;
    const last = this.sql.exec<{ due: number | null }>(`SELECT MAX(check_at_ms) AS due
      FROM standby_coordinator_slot WHERE phase = 'ready' AND slot_name <> ?`, slotName).toArray()[0]?.due;
    const due = Math.max(now + STANDBY_READY_REPROBE_MS,
      (last ?? now) + Math.ceil(STANDBY_READY_REPROBE_MS / target));
    this.sql.exec(`UPDATE standby_coordinator_slot SET phase = 'ready', check_at_ms = ?
      WHERE slot_name = ? AND phase IN ('ready', 'provisioning')`, due, slotName);
  }

  readClaim(claimId: string): StandbyClaimRow | null {
    return this.sql.exec<StandbyClaimRow>(`SELECT claim_id, slot_name
      FROM standby_claim_tombstone WHERE claim_id = ?`, claimId).toArray()[0] ?? null;
  }

  claimReadySlot(claimId: string, now: number): string | null {
    const row = this.sql.exec<{ slot_name: string }>(`SELECT slot_name
      FROM standby_coordinator_slot WHERE phase = 'ready'
      ORDER BY check_at_ms, slot_name LIMIT 1`).toArray()[0];
    if (!row) return null;
    this.forgetSlot(row.slot_name);
    this.sql.exec(`INSERT INTO standby_claim_tombstone
      (claim_id, slot_name, claimed_at_ms, check_at_ms) VALUES (?, ?, ?, ?)`,
    claimId, row.slot_name, now, now + HOSTED_STANDBY_ORPHAN_GRACE_MS);
    return row.slot_name;
  }

  rememberDrain(slotName: string, now: number): void {
    this.sql.exec(`INSERT INTO standby_coordinator_slot (slot_name, phase, check_at_ms)
      VALUES (?, 'draining', ?) ON CONFLICT(slot_name) DO UPDATE
      SET phase = 'draining', check_at_ms = excluded.check_at_ms`, slotName, now);
  }

  makeDrainDue(slotName: string, now: number): void {
    this.sql.exec(`UPDATE standby_coordinator_slot SET check_at_ms = ?
      WHERE slot_name = ? AND phase = 'draining'`, now, slotName);
  }

  takeCleanupBatch(now: number, preparing: ReadonlySet<string>): CleanupTarget[] {
    const slots = this.sql.exec<StandbySlotRow>(`SELECT slot_name, phase, check_at_ms
      FROM standby_coordinator_slot WHERE phase = 'draining' AND check_at_ms <= ?
      ORDER BY check_at_ms, slot_name LIMIT ?`, now,
    STANDBY_CLEANUP_BATCH_SIZE + STANDBY_PARALLELISM).toArray()
      .filter((row) => !preparing.has(row.slot_name)).slice(0, STANDBY_CLEANUP_BATCH_SIZE);
    const claims = this.sql.exec<StandbyClaimRow>(`SELECT claim_id, slot_name
      FROM standby_claim_tombstone WHERE check_at_ms <= ?
      ORDER BY check_at_ms, claim_id LIMIT ?`, now, STANDBY_CLEANUP_BATCH_SIZE).toArray();
    // Move attempted records behind untouched records before I/O, so one bad
    // target cannot monopolize the indexed batch after retries or a reset.
    for (const slot of slots) this.makeDrainDue(slot.slot_name, now + HOSTED_STANDBY_RETRY_MS);
    for (const claim of claims) this.sql.exec(
      "UPDATE standby_claim_tombstone SET check_at_ms = ? WHERE claim_id = ?",
      now + HOSTED_STANDBY_RETRY_MS, claim.claim_id,
    );
    return [
      ...slots.map((slot) => ({ slotName: slot.slot_name })),
      ...claims.map((claim) => ({ slotName: claim.slot_name, claimId: claim.claim_id })),
    ];
  }

  forgetSlot(slotName: string): void {
    this.sql.exec("DELETE FROM standby_coordinator_slot WHERE slot_name = ?", slotName);
  }

  deleteClaim(claimId: string): void {
    this.sql.exec("DELETE FROM standby_claim_tombstone WHERE claim_id = ?", claimId);
  }

  hasWork(): boolean {
    return this.sql.exec<{ present: number }>(`SELECT
      EXISTS (SELECT 1 FROM standby_coordinator_slot)
      OR EXISTS (SELECT 1 FROM standby_claim_tombstone) AS present`).toArray()[0]?.present === 1;
  }

  nextProofAt(): number | null {
    return this.sql.exec<{ check_at_ms: number }>(`SELECT check_at_ms
      FROM standby_coordinator_slot WHERE phase = 'ready'
      ORDER BY check_at_ms LIMIT 1`).toArray()[0]?.check_at_ms ?? null;
  }

  private selectMeta(): StandbyCoordinatorMetaRow | null {
    return this.sql.exec<StandbyCoordinatorMetaRow>(`SELECT release_id, region
      FROM standby_coordinator_meta WHERE singleton = 1`).toArray()[0] ?? null;
  }
}

async function withRpcDeadline<T>(
  operation: () => Promise<T>, timeoutMs: number, onLateSettlement?: () => void,
): Promise<T> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(operation);
  // Both branches observe settlement; a rejected late RPC is not unhandled.
  void work.then(() => { if (timedOut) onLateSettlement?.(); },
    () => { if (timedOut) onLateSettlement?.(); });
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("Hosted standby RPC deadline exceeded."));
      }, timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

type StandbyPreparationFailureReason =
  | "health_unavailable"
  | "image_mismatch"
  | "invalid_proof"
  | "not_eligible"
  | "rpc_error"
  | "stale_release"
  | "timeout";

function classifyStandbyPreparationFailureReason(
  error: unknown,
  errorCode: string,
): StandbyPreparationFailureReason {
  if (errorCode === "timeout") return "timeout";
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("release is stale") || message.includes("drain-only")) {
    return "stale_release";
  }
  if (
    message.includes("runner_image_fingerprints")
    || message.includes("hosted_worker_release_id")
  ) {
    return "image_mismatch";
  }
  if (message.includes("preparation proof is invalid") || message.includes("pristine readiness proof")) {
    return "invalid_proof";
  }
  if (message.includes("not eligible")) {
    return "not_eligible";
  }
  if (message.includes("health proof was unavailable")) {
    return "health_unavailable";
  }
  return "rpc_error";
}

function requireReleaseAndRegion(input: { releaseId: string; region: string }): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(input.releaseId)) {
    throw new ContractValidationError("Hosted standby release id is invalid.");
  }
  if (input.region !== HOSTED_RUNNER_REGION && input.region !== HOSTED_STANDBY_REGION) {
    throw new ContractValidationError("Hosted standby region is invalid.");
  }
}

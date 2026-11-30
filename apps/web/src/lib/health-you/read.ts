import "server-only";
import { questionsForClient } from "./questions";
import { scheduleBrowserVaultRefresh } from "../browser-vault/session-handler";
import { after } from "next/server";
import { randomUUID } from "node:crypto";
import { resolveFloatingIsoTimestampInTimeZone, toLocalDayKey } from "@murphai/contracts";
import { assessBrowserVaultReplicaFreshness } from "@murphai/hosted-execution";
import { parseHostedBrowserVaultReplicaRef } from "@murphai/hosted-execution/parsers";
import * as z from "@murphai/contracts/zod-runtime";
import type { HealthYouCache, Prisma } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { assertGameMemberAuthCurrentForRead } from "../game/http/auth";
import { gameNotFound } from "../game/http/errors";
import { gameMediaUrl } from "../game/views";
import { openGameTexts } from "../game/crypto";
import { createHostedOpaqueIdentifier } from "../hosted-onboarding/contact-privacy";
import { hostedOnboardingError, isHostedOnboardingError } from "../hosted-onboarding/errors";
import { readHostedBrowserVaultReplicaState } from "../hosted-workspace/store";
import { openHealthTexts, sealHealthTexts } from "../health-wins/crypto";
import { settleHealthReads, withInputAuthority } from "../health-wins/input-authority";
import { isHealthYouEnabled } from "../health-wins/flag";
import { waitForAbortableSettlement } from "../hosted-onboarding/abortable-settlement";
import { runWithFreshHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { YouReadTiming, type ReadKind } from "./read-timing";
import { getPrisma } from "../prisma";
import { bundleSchema, workingOnSnapshotSchema, type Person, type WorkingOnSnapshot } from "./contract";
import { MODEL_VERSION } from "./engine";
import { mondayOf, saveShownWeeks, withShownWeeks } from "./age-history";
import { readYouInputs } from "./inputs";
import { gameProofs, habitEvidence } from "./game-habits";
import { buildViews, emptyYou } from "./views";
import { observeAgeSetup } from "./notice-state";
import { readThisWeek } from "./this-week";
import { offset } from "./engine/model";

const cacheSchema = z.object({
  timeZone: z.string(),
  generatedAt: z.iso.datetime().optional(),
  workingOn: workingOnSnapshotSchema.optional(),
  views: bundleSchema,
});
// 16: the sealed bundle includes the optional Working on preview.
// 15: question hints and corrected diagnosis, eligibility and display values.
// 14: R25 replays habit answers and adds dated context questions.
// 13: daily questions keep the day's card and habit factors follow age eligibility
// (12: blood results carry the lab's flag and range; 11 was the saved age weeks).
export const YOU_SCHEMA_VERSION = 16;
function binding(memberId: string, revision: string) {
  return { memberId, table: "health_you_cache", rowId: revision, field: "views" } as const;
}
async function open(row: HealthYouCache, signal: AbortSignal, timing?: YouReadTiming) {
  const decrypt = () => openHealthTexts(
    [{ ...binding(row.memberId, row.revision), value: row.viewsEncrypted }],
    signal,
  );
  const [text] = await (timing ? timing.measure("cacheDecrypt", decrypt) : decrypt());
  try {
    const decoded = cacheSchema.safeParse(JSON.parse(text));
    return decoded.success ? decoded.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
export function dependencyKey(
  memberId: string,
  ref: NonNullable<ReturnType<typeof parseHostedBrowserVaultReplicaRef>>,
  zone: string,
  date: string,
  gameRevision = "",
) {
  return createHostedOpaqueIdentifier(
    "health-you-view",
    JSON.stringify([
      memberId,
      MODEL_VERSION,
      YOU_SCHEMA_VERSION,
      ref.dataVersion,
      ref.generatedAt,
      ref.objectKey,
      ref.generation,
      zone,
      date,
      gameRevision,
    ]),
  )!;
}
export async function publishCache(
  tx: Prisma.TransactionClient,
  observed: HealthYouCache | null,
  row: HealthYouCache,
) {
  if (!observed)
    return (await tx.healthYouCache.createMany({ data: [row], skipDuplicates: true })).count === 1;
  return (
    (
      await tx.healthYouCache.updateMany({
        where: { memberId: row.memberId, revision: observed.revision },
        data: { revision: row.revision, dependency: row.dependency, viewsEncrypted: row.viewsEncrypted },
      })
    ).count === 1
  );
}
async function publishView(
  tx: Prisma.TransactionClient,
  observed: HealthYouCache | null,
  row: HealthYouCache,
  weeks: Parameters<typeof saveShownWeeks>[1],
  points: string[],
) {
  const published = await publishCache(tx, observed, row);
  if (published) await saveShownWeeks(tx, weeks, points);
  return published;
}
async function authority(auth: HostedNativeMemberAuth, tx: Prisma.TransactionClient) {
  await assertGameMemberAuthCurrentForRead(auth, tx);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma: tx });
}
function unavailable() {
  return hostedOnboardingError({
    code: "HEALTH_YOU_UNAVAILABLE",
    httpStatus: 503,
    retryable: true,
    message: "Your health view could not load. Try again.",
  });
}
type Cache = NonNullable<Awaited<ReturnType<typeof open>>>;
type ViewResult = {
  views: Cache["views"];
  timeZone: string;
  revision: string;
  workingOn?: WorkingOnSnapshot;
  stale: { since: string; text: string } | null;
  /** The replica is current and this saved view is being rebuilt after the response: read again shortly. */
  refreshing?: true;
};
type ReadContext = {
  member: { id: string; createdAt: Date };
  clock: Date;
  signal: AbortSignal;
  checkAuthority: (tx: Prisma.TransactionClient) => Promise<void>;
  timing: YouReadTiming;
  sessionId?: string;
};

async function readObservedCache(ctx: ReadContext, enroll: boolean) {
  const { member: { id: memberId }, timing, signal } = ctx;
  const db = getPrisma();
  const [snapshot, notice] = await settleHealthReads([
    (async () => {
      const observed = await timing.measure("cacheRead", () => db.healthYouCache.findUnique({ where: { memberId } }));
      const cached = observed ? await timing.measure("cacheOpen", () => open(observed, signal, timing)) : null;
      return { observed, cached };
    })(),
    enroll ? timing.measure("notice", () => db.healthAgeNotice.findUnique({ where: { memberId }, select: { memberId: true } })) : null,
  ]);
  if (enroll && !notice) {
    await timing.measure("notice", () => db.$transaction(async tx => {
      await ctx.checkAuthority(tx);
      await observeAgeSetup(tx, memberId, snapshot.cached?.views.you.state === "ready", ctx.clock);
    }));
  }
  return snapshot;
}

async function dependencies({ member: { id: userId }, clock, timing }: ReadContext) {
  const workspace = await timing.measure("workspace", () => readHostedBrowserVaultReplicaState({ userId }));
  const ref = parseHostedBrowserVaultReplicaRef(workspace?.browserVaultReplicaRef ?? null, "Private health view");
  const fresh = assessBrowserVaultReplicaFreshness({ now: clock.toISOString(), replicaRef: ref }).freshness === "fresh";
  if (!ref || !fresh) return null;
  const proofs = await timing.measure("gameProofs", () => gameProofs(getPrisma(), userId, clock));
  return { workspace, ref, proofs };
}

type Snapshot = Awaited<ReturnType<typeof readObservedCache>>;
type Dependencies = NonNullable<Awaited<ReturnType<typeof dependencies>>>;

async function rebuild(
  { member, clock, signal, checkAuthority, timing }: ReadContext,
  { observed, cached }: Snapshot,
  { workspace, ref, proofs }: Dependencies,
): Promise<ViewResult> {
  const db = getPrisma(), memberId = member.id;
  const limit = await timing.measure("rateLimit", () =>
    hostedAuthRateLimitStorage(db).consume("health-you-compute:member:" + memberId, { max: 12, window: 60 }));
  if (!limit.allowed) throw unavailable();
  const inputs = await timing.measure("inputs", () =>
    readYouInputs(memberId, signal, clock, member.createdAt, workspace, { timing })).catch((error) => {
    signal.throwIfAborted();
    if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    throw unavailable();
  });
  if (inputs.sourceRevision !== ref.dataVersion) throw unavailable();
  inputs.evidence.habits = await timing.measure("habitEvidence", () => habitEvidence(db, memberId, proofs.rows, inputs.timeZone, signal));
  const views = await timing.measure("buildViews", () => buildViews(inputs, cached?.views));
  const dependency = dependencyKey(memberId, ref, inputs.timeZone, inputs.asOf, proofs.revision);
  const revision = randomUUID();
  const weeks = await timing.measure("shownWeeks", () => withShownWeeks(memberId, views, inputs.asOf, signal));
  const [viewsEncrypted, ...points] = await timing.measure("seal", () => sealHealthTexts(
    [{ ...binding(memberId, revision), value: JSON.stringify({ timeZone: inputs.timeZone, generatedAt: ref.generatedAt, workingOn: inputs.workingOn, views }) }, ...weeks],
    signal,
  ));
  const won = await timing.measure("publish", () => db.$transaction(async (tx) => {
    await checkAuthority(tx);
    const current = await readHostedBrowserVaultReplicaState({ userId: memberId, prisma: tx });
    const latest = parseHostedBrowserVaultReplicaRef(current?.browserVaultReplicaRef ?? null, "Private health view");
    const now = new Date();
    if (!latest || assessBrowserVaultReplicaFreshness({ now, replicaRef: latest }).freshness !== "fresh" ||
      dependencyKey(memberId, latest, inputs.timeZone, toLocalDayKey(now, inputs.timeZone),
      (await gameProofs(tx, memberId, now)).revision) !== dependency) throw unavailable();
    signal.throwIfAborted();
    return publishView(tx, observed, { memberId, dependency, revision, viewsEncrypted }, weeks, points);
  }));
  if (!won) {
    const winner = await db.healthYouCache.findUnique({ where: { memberId } });
    if (!winner || winner.dependency !== dependency) throw unavailable();
    const stored = await open(winner, signal);
    if (!stored) throw unavailable();
    return { ...stored, revision: winner.revision, stale: null };
  }
  return { views, revision, timeZone: inputs.timeZone, workingOn: inputs.workingOn, stale: null };
}

// Only pending work is shared. The publication transaction arbitrates across Web instances.
const pending = new Map<string, Promise<ViewResult>>();
function rebuildOnce(ctx: ReadContext, snapshot: Snapshot, source: Dependencies) {
  const { member, sessionId, timing, signal } = ctx;
  timing.cache = "miss";
  if (!sessionId) return rebuild(ctx, snapshot, source);
  const zone = snapshot.cached?.timeZone ?? "UTC";
  const target = dependencyKey(member.id, source.ref, zone, toLocalDayKey(ctx.clock, zone), source.proofs.revision);
  const key = JSON.stringify([member.id, sessionId, snapshot.observed?.revision, target]);
  let work = pending.get(key);
  if (work) {
    timing.cache = "joined";
  } else {
    // A cancelled waiter cannot cancel a sibling's work or close its crypto scope.
    work = runWithFreshHostedDomainRootUnwrapCache(() =>
      rebuild({ ...ctx, signal: AbortSignal.timeout(12000) }, snapshot, source)).finally(() => pending.delete(key));
    pending.set(key, work);
  }
  return timing.measure("computeWait", () => waitForAbortableSettlement(work, signal));
}

function scheduleRefresh(ctx: ReadContext, kind: ReadKind) {
  const refresh = async () => {
    const timing = new YouReadTiming();
    let completed = false;
    try {
      await runWithFreshHostedDomainRootUnwrapCache(async () => {
        await getPrisma().$transaction(ctx.checkAuthority);
        // Re-read the pointer and cache. Another request may already have finished.
        await computed({ ...ctx, clock: new Date(), signal: AbortSignal.timeout(12000), timing });
      });
      completed = true;
    } catch {
      // The next owner read retries; the previously sealed view stays readable.
    } finally {
      timing.log({ kind, mode: "refresh", cache: timing.cache, completed });
    }
  };
  try {
    after(refresh);
  } catch {
    // Outside a Next request there is no post-response lifetime.
    ctx.timing.log({ kind, mode: "refresh", scheduled: false });
  }
}

function preserveDenial(error: unknown) {
  if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
}

async function computed(ctx: ReadContext, ownerKind?: ReadKind, markerKey?: string): Promise<ViewResult> {
  const { member, clock, timing } = ctx;
  const [snapshot, source] = await settleHealthReads([
    readObservedCache(ctx, ownerKind === "you"),
    dependencies(ctx).catch(error => {
      if (!ownerKind) throw error;
      preserveDenial(error);
      return undefined;
    }),
  ]);
  const { cached, observed } = snapshot;
  if (source === null && ownerKind) scheduleBrowserVaultRefresh(member.id);
  if (cached && observed) {
    const result = { views: cached.views, timeZone: cached.timeZone, revision: observed.revision, workingOn: cached.workingOn };
    if (source && observed.dependency === dependencyKey(member.id, source.ref, cached.timeZone,
      toLocalDayKey(clock, cached.timeZone), source.proofs.revision)) {
      timing.cache = "hit";
      return { ...result, stale: null };
    }
    const hasDetail = ownerKind === "marker"
      ? markerKey && Object.hasOwn(cached.views.markers, markerKey)
      : ownerKind && cached.views[ownerKind];
    if (ownerKind && (hasDetail || !source) && cached.views.you.version === MODEL_VERSION) {
      timing.cache = "stale";
      if (source !== null) scheduleRefresh(ctx, ownerKind);
      // Current measurements, only the saved view is behind (a new day, a new
      // publication, a game change): no stale note, the app reads again.
      if (source) return { ...result, stale: null, refreshing: true };
      // Legacy bundles have only a local day. Use its start, or the observation time at an ambiguous midnight.
      const since = cached.generatedAt
        ?? resolveFloatingIsoTimestampInTimeZone(cached.views.you.asOf + "T00:00:00", cached.timeZone)?.timestamp
        ?? clock.toISOString();
      return {
        ...result,
        stale: { since, text: "Showing your last available measurements." },
      };
    }
  }
  if (!source) {
    timing.cache = "miss";
    throw unavailable();
  }
  return rebuildOnce(ctx, snapshot, source);
}

async function readOwnerProfile(memberId: string, signal: AbortSignal, timing: YouReadTiming) {
  const saved = await timing.measure("profileRead", () => getPrisma().gameProfile.findUnique({
    where: { memberId },
    select: { timeZone: true, photoKey: true, firstNameEncrypted: true },
  }));
  const [name] = await timing.measure("profileOpen", () => openGameTexts(
    [{ memberId, table: "game_profile", rowId: memberId, field: "first_name", value: saved?.firstNameEncrypted }],
    signal,
  ));
  const profile: Person = {
    memberId,
    firstName: name ?? "You",
    avatarUrl: saved?.photoKey ? gameMediaUrl(saved.photoKey) : null,
  };
  return { profile, timeZone: saved?.timeZone };
}

export async function readPrivateYou(
  auth: HostedNativeMemberAuth,
  kind: ReadKind,
  requestSignal: AbortSignal,
  key?: string,
  headers?: Headers,
  timing = new YouReadTiming(),
) {
  const memberId = auth.member.id, clock = new Date();
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(12000)]);
  const checkAuthority = (tx: Prisma.TransactionClient) => authority(auth, tx);
  const ctx = { member: auth.member, clock, signal, checkAuthority, timing, sessionId: auth.sessionId };
  return withInputAuthority(
    () => timing.measure("authority", () => getPrisma().$transaction(checkAuthority)),
    async () => {
      if (kind === "you") {
        const [owner, result] = await settleHealthReads([
          readOwnerProfile(memberId, signal, timing),
          computed(ctx, kind).catch(error => {
            preserveDenial(error);
            requestSignal.throwIfAborted();
            return null;
          }),
        ]);
        if (!result) {
          if (owner.timeZone) return emptyYou(owner.profile, toLocalDayKey(clock, owner.timeZone));
          throw unavailable();
        }
        const { views, stale, refreshing } = result;
        const you = views.you;
        const live = await timing.measure("thisWeek", () => readThisWeek(memberId, you.asOf, clock, signal, result.workingOn, timing)).catch(error => {
          preserveDenial(error);
          requestSignal.throwIfAborted();
          if (!stale) throw error;
          return [];
        });
        return {
          ...you,
          questions: questionsForClient(views, headers),
          profile: owner.profile,
          stale,
          ...(refreshing && { refreshing }),
          factors: you.factors.map(f => stale ? { ...f, state: "stale" as const } : f),
          thisWeek: [...live, ...you.thisWeek],
        };
      }
      const { views, stale, refreshing } = await computed(ctx, kind, key).catch(error => {
        preserveDenial(error);
        requestSignal.throwIfAborted();
        throw unavailable();
      });
      const detail = kind === "marker" ? key && Object.hasOwn(views.markers, key) ? views.markers[key] : null : views[kind];
      if (!detail) {
        if (kind === "marker") throw gameNotFound();
        throw hostedOnboardingError({
          code: "HEALTH_YOU_NOT_READY", httpStatus: 409, message: "There is no personal estimate for this period yet.",
        });
      }
      return { ...detail, stale, ...(refreshing && { refreshing }) };
    },
  );
}

/** Profile callers authorize the audience and the selector. The owner still needs vault authority. */
export async function readYouAgeForPin(memberId: string) {
  return readDisplayableAge(memberId, AbortSignal.timeout(12000));
}

export async function readDisplayableAge(memberId: string, signal: AbortSignal) {
  if (!isHealthYouEnabled(memberId)) return null;
  const db = getPrisma();
  const check = (tx: Prisma.TransactionClient) => assertBrowserVaultMemberAuthority({ memberId, prisma: tx });
  try {
    return await withInputAuthority(
      () => check(db),
      async () => {
        const member = await db.hostedMember.findUniqueOrThrow({
          where: { id: memberId },
          select: { id: true, createdAt: true },
        });
        const { views, revision, timeZone, stale } = await computed({
          member, clock: new Date(), signal, checkAuthority: check, timing: new YouReadTiming(),
        });
        const age = views.you.age;
        return !stale && views.you.state === "ready" && age
          ? { value: age.value, gap: age.gap, revision, timeZone }
          : null;
      },
    );
  } catch (error) {
    if (
      isHostedOnboardingError(error) &&
      (error.code === "HEALTH_YOU_UNAVAILABLE" || [403, 404].includes(error.httpStatus))
    )
      return null;
    throw error;
  }
}

/** Read only the owner's existing estimate. A cache miss never starts a model run here. */
export async function cachedAgeChange(memberId: string, signal: AbortSignal) {
  if (!isHealthYouEnabled(memberId)) return null;
  const db = getPrisma();
  const row = await db.healthYouCache.findUnique({ where: { memberId } });
  if (!row) return null;
  const saved = await open(row, signal);
  if (!saved || saved.views.you.state !== "ready") return null;
  const points = saved.views.age?.history ?? [];
  const latest = points.at(-1);
  const prior = points.at(-2);
  // Saved weeks fall on the last day Murph computed them, so compare calendar weeks.
  if (!latest || !prior || mondayOf(prior.date) !== mondayOf(offset(latest.date, -7))) return null;
  const tenths = Math.round(latest.age * 10) - Math.round(prior.age * 10);
  if (Math.abs(tenths) < 2) return null;
  if (!prior.reconstructed) {
    const savedWeek = await db.healthAgeWeek.findUnique({
      where: { memberId_weekStart: { memberId, weekStart: mondayOf(prior.date) } },
      select: { modelVersion: true },
    });
    if (savedWeek?.modelVersion !== saved.views.you.version) return null;
  }
  if (!await isYouAgePinCurrent(db, memberId, { revision: row.revision, timeZone: saved.timeZone })) return null;
  return { date: mondayOf(latest.date), tenths, timeZone: saved.timeZone };
}

export async function isYouAgePinCurrent(
  tx: Prisma.TransactionClient,
  memberId: string,
  offer: { revision: string; timeZone: string },
) {
  // Lock both the publication pointer and cache row through the pin write.
  const [row] = await tx.$queryRaw<{ ref: unknown; dependency: string }[]>`
    SELECT w.browser_vault_replica_ref AS ref, c.dependency
    FROM hosted_workspace w JOIN health_you_cache c ON c.member_id = w.user_id
    WHERE w.user_id = ${memberId} AND c.revision = ${offer.revision}::uuid FOR SHARE OF w, c`;
  const ref = row && parseHostedBrowserVaultReplicaRef(row.ref, "Private health pin");
  const clock = new Date();
  return Boolean(
    ref &&
      assessBrowserVaultReplicaFreshness({ now: clock.toISOString(), replicaRef: ref }).freshness ===
        "fresh" &&
      row.dependency ===
        dependencyKey(
          memberId,
          ref,
          offer.timeZone,
          toLocalDayKey(clock, offer.timeZone),
          (await gameProofs(tx, memberId, clock)).revision,
        ),
  );
}

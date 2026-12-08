import "server-only";
import {
  readAcceptedYouAdmissions,
  type AcceptedDemographicsPatch,
  type AcceptedYouAdmissions,
} from "./accepted-answers";
import { overlayPendingDemographics } from "../member-actions/pending";
import { questionsForClient } from "./questions";
import { scheduleBrowserVaultRefresh } from "../browser-vault/session-handler";
import { after } from "next/server";
import { randomUUID } from "node:crypto";
import { resolveFloatingIsoTimestampInTimeZone, toLocalDayKey } from "@murphai/contracts";
import { assessBrowserVaultReplicaFreshness } from "@murphai/hosted-execution";
import { parseHostedBrowserVaultReplicaRef } from "@murphai/hosted-execution/parsers";
import * as z from "@murphai/contracts/zod-runtime";
import { type HealthYouCache, Prisma } from "@prisma/client";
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
import { currentStepCounts, datedClearance } from "../health-time/vault-facts";
import { isHealthEnabled } from "../health-wins/flag";
import { waitForAbortableSettlement } from "../hosted-onboarding/abortable-settlement";
import { runWithFreshHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { YouReadTiming, type ReadKind } from "./read-timing";
import { getPrisma } from "../prisma";
import { bundleSchema, type Person } from "./contract";
import type { AcceptedAnswer } from "./checkins";
import { MODEL_VERSION } from "./engine";
import { mondayOf, saveShownWeeks, withShownWeeks } from "./age-history";
import { readYouInputs } from "./inputs";
import { gameProofs, habitEvidence } from "./game-habits";
import { buildCurrentViews, buildViews, emptyYou } from "./views";
import { observeAgeSetup } from "./notice-state";
import { goalDay } from "./commitments/store";
import { withRecordedRuns } from "./commitments/recorded-runs";
import { readThisWeek } from "./this-week";
import { offset } from "./engine/model";

const cacheSchema = z.object({
  timeZone: z.string(),
  timeEligible: z.boolean().optional(),
  timeStepCounts: z.array(z.object({ stream: z.string(), day: z.iso.date(), count: z.number().int(), at: z.iso.datetime(), full: z.boolean() })).optional(),
  timeZoneDays: z.array(z.iso.date()).optional(),
  timeLegacyMovementDays: z.array(z.iso.date()).optional(),
  timeMovementDays: z.array(z.iso.date()).optional(),
  generatedAt: z.iso.datetime().optional(),
  views: bundleSchema,
  // The quiz answers and demographics this publication already holds, so warm reads skip settled actions.
  publication: z.object({
    dataVersion: z.string(),
    answerIds: z.array(z.string()).max(128),
    demographics: z.object({
      birthYear: z.number().int().nullable(),
      birthYearPrecision: z.enum(["exact", "approximate"]).nullable(),
      birthYearSource: z.enum(["dob", "year", "age"]).nullable().optional(),
      biologicalSex: z.enum(["female", "male"]).nullable(),
      status: z.enum(["resolved", "unresolved"]),
    }).optional(),
  }).optional(),
});
// 32: Murph's own range decides 32 lab tests whatever their lab printed, so a cached view's flags, bars and years are stale.
// 31: one result per analyte, with its value text, comparator or worked-out mark; rows carry their lab's flag.
// 30: goal facts reconcile watch source dates and retain intervals for every matched copy.
// 29: goal facts retain timed watch runs for matching phone recordings.
// 28: a lab result sent with no range carries Murph's typical range, marked as Murph's.
// 24: weekly goal ideas price lifting, zone minutes and bedtime with no row yet.
// 23: the bundle holds the daily numbers weekly goals count from; This week has no fixed targets.
// 19: R26 selects one lifting frequency across the three evidence sources.
// 17: model adjustments (similar-people comparison, estimate range) get no factor row.
// 16: the sealed bundle includes the optional Working on preview and the
// publication's answer ids, and daily health questions count in quiz progress.
// 15: question hints and corrected diagnosis, eligibility and display values.
// 14: R25 replays habit answers and adds dated context questions.
// 13: daily questions keep the day's card and habit factors follow age eligibility
// (12: blood results carry the lab's flag and range; 11 was the saved age weeks).
export const YOU_SCHEMA_VERSION = 32;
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
      "time-projection-2",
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
  /** A quiz preview holds only the current views, not history. */
  views: Cache["views"] | ReturnType<typeof buildCurrentViews>;
  timeZone: string;
  /** Null for a quiz preview: it is never published. */
  revision: string | null;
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

async function dependencies({ member: { id: userId }, clock, timing }: ReadContext, allowStale = false) {
  const workspace = await timing.measure("workspace", () => readHostedBrowserVaultReplicaState({ userId }));
  const ref = parseHostedBrowserVaultReplicaRef(workspace?.browserVaultReplicaRef ?? null, "Private health view");
  if (!ref) return null;
  const freshness = assessBrowserVaultReplicaFreshness({ now: clock.toISOString(), replicaRef: ref });
  const fresh = freshness.freshness === "fresh";
  // Keep >24h replicas readable for owner pending-action previews while still refreshing.
  if (!fresh && (!allowStale || freshness.reason !== "max_age_exceeded")) return null;
  const proofs = await timing.measure("gameProofs", () => gameProofs(getPrisma(), userId, clock));
  return { workspace, ref, proofs, fresh };
}

type Snapshot = Awaited<ReturnType<typeof readObservedCache>>;
type Dependencies = NonNullable<Awaited<ReturnType<typeof dependencies>>>;

type Inputs = Awaited<ReturnType<typeof readYouInputs>>;

function consumeCompute(memberId: string, timing: YouReadTiming) {
  return timing.measure("rateLimit", () =>
    hostedAuthRateLimitStorage(getPrisma()).consume("health-you-compute:member:" + memberId, { max: 12, window: 60 }));
}

async function readInputs(
  { member, clock, signal, timing }: ReadContext,
  { workspace, ref, proofs }: Dependencies,
  accepted: readonly AcceptedAnswer[] = [],
  acceptedDemographics: readonly AcceptedDemographicsPatch[] = [],
  allowStale = false,
) {
  const inputs = await timing.measure("inputs", () =>
    readYouInputs(member.id, signal, clock, member.createdAt, workspace, {
      timing,
      accepted,
      ...(acceptedDemographics.length ? { acceptedDemographics } : {}),
      ...(allowStale ? { allowStale: true } : {}),
    }));
  if (inputs.sourceRevision !== ref.dataVersion) throw unavailable();
  inputs.evidence.habits = await timing.measure("habitEvidence", () =>
    habitEvidence(getPrisma(), member.id, proofs.rows, inputs.timeZone, signal));
  return inputs;
}

function inputFailure(signal: AbortSignal) {
  return (error: unknown): never => {
    signal.throwIfAborted();
    if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    throw unavailable();
  };
}

async function rebuild(
  ctx: ReadContext,
  { observed, cached }: Snapshot,
  source: Dependencies,
  read?: Inputs,
): Promise<ViewResult> {
  const { member, signal, checkAuthority, timing } = ctx, { ref, proofs } = source;
  const db = getPrisma(), memberId = member.id;
  let inputs = read;
  if (!inputs) {
    if (!(await consumeCompute(memberId, timing)).allowed) throw unavailable();
    inputs = await readInputs(ctx, source).catch(inputFailure(signal));
  }
  const views = await timing.measure("buildViews", () => buildViews(inputs, cached?.views));
  const dependency = dependencyKey(memberId, ref, inputs.timeZone, inputs.asOf, proofs.revision);
  const revision = randomUUID();
  const weeks = await timing.measure("shownWeeks", () => withShownWeeks(memberId, views, inputs.asOf, signal));
  const time = datedClearance(inputs);
  const [viewsEncrypted, ...points] = await timing.measure("seal", () => sealHealthTexts(
    [{ ...binding(memberId, revision), value: JSON.stringify({
      timeEligible: time.eligible, timeStepCounts: currentStepCounts(inputs), timeLegacyMovementDays: time.legacyDates, timeMovementDays: time.dates, timeZoneDays: time.zones,
      timeZone: inputs.timeZone, generatedAt: ref.generatedAt, views,
      publication: {
        dataVersion: ref.dataVersion,
        answerIds: inputs.publishedAnswerIds ?? [],
        ...(inputs.publishedDemographics ? { demographics: inputs.publishedDemographics } : {}),
      },
    }) }, ...weeks],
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
  const published = inputs;
  try {
    after(async () => {
      try {
        signal.throwIfAborted();
        const { reconcileTime } = await import("../health-time/reconcile");
        await runWithFreshHostedDomainRootUnwrapCache(() => reconcileTime(memberId, { inputs: published, revision, time }, new Date(), signal));
      } catch { /* The next admitted publication can retry. */ }
    });
  } catch { /* No after-response lifetime outside a request. */ }
  return { views, revision, timeZone: inputs.timeZone, stale: null };
}

function filterAdmissionsForView(
  raw: AcceptedYouAdmissions,
  kind: ReadKind,
  samePublication: boolean,
  published: Cache["publication"],
): AcceptedYouAdmissions {
  const answers = kind === "you" || kind === "lifestyle" ? raw.answers : [];
  const cachedDemo = samePublication ? published?.demographics : undefined;
  const alreadyMatches = Boolean(
    cachedDemo && raw.demographics.length > 0 && !overlayPendingDemographics(cachedDemo, raw.demographics).changed,
  );
  return {
    answers,
    demographics: alreadyMatches ? [] : raw.demographics,
    hasSettledDemographics: !samePublication && raw.hasSettledDemographics,
    ...(raw.maxPendingSeq === undefined ? {} : { maxPendingSeq: raw.maxPendingSeq }),
  };
}

/** Quiz answers and demographics edits the runtime accepted that this view's publication doesn't hold yet. */
async function acceptedAdmissions(
  ctx: ReadContext,
  kind: ReadKind | undefined,
  cached: Cache | null,
  source: Dependencies | null | undefined,
): Promise<AcceptedYouAdmissions> {
  const empty: AcceptedYouAdmissions = { answers: [], demographics: [], hasSettledDemographics: false };
  if (!source || !kind) return empty;
  const { member, clock, signal, timing } = ctx, { ref } = source;
  const published = cached?.publication;
  // A replica newer than the saved view may hold actions the saved view
  // doesn't show yet: look back to the saved view's publication, so they
  // keep showing until it's rebuilt.
  const samePublication = published?.dataVersion === ref.dataVersion;
  const since = samePublication ? ref.generatedAt : cached?.generatedAt ?? ref.generatedAt;
  const ids = published?.answerIds ?? [];
  try {
    const raw = await timing.measure("quizAnswers", () =>
      readAcceptedYouAdmissions(member.id, since, clock, ids, ref.generatedAt, ref.memberActionsThrough));
    return filterAdmissionsForView(raw, kind, samePublication, published);
  } catch (error) {
    signal.throwIfAborted();
    if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    console.warn("Private action receipt preview unavailable.");
    return empty;
  }
}

const PREVIEW_CACHE_TTL_MS = 30_000;
const MAX_PREVIEW_CACHE_ENTRIES = 64;
const pendingPreview = new Map<string, Promise<ViewResult | null>>();
const previewCache = new Map<string, { expiresAtMs: number; result: ViewResult }>();

function previewCacheKey(
  ctx: ReadContext,
  source: Dependencies,
  admissions: AcceptedYouAdmissions,
  kind: ReadKind,
  cachedTimeZone: string | undefined,
): string | null {
  if (!ctx.sessionId) return null;
  const zone = cachedTimeZone ?? "UTC";
  const scope = admissions.demographics.length > 0 ? "full" : kind;
  return JSON.stringify([
    ctx.member.id,
    ctx.sessionId,
    source.ref.dataVersion,
    source.ref.generatedAt,
    source.ref.objectKey,
    source.proofs.revision,
    source.fresh ? "fresh" : "stale",
    toLocalDayKey(ctx.clock, zone),
    scope,
    admissions.maxPendingSeq ?? "",
    admissions.answers.map((a) => a.id),
    admissions.demographics.map((d) => [d.id, d.applied]),
  ]);
}

function readPreviewCache(key: string, nowMs: number): ViewResult | null {
  const hit = previewCache.get(key);
  if (!hit) return null;
  if (hit.expiresAtMs <= nowMs) {
    previewCache.delete(key);
    return null;
  }
  previewCache.delete(key);
  previewCache.set(key, hit);
  return hit.result;
}

function rememberPreviewCache(key: string, result: ViewResult, nowMs: number): void {
  if (result.revision !== null) return;
  previewCache.delete(key);
  previewCache.set(key, { expiresAtMs: nowMs + PREVIEW_CACHE_TTL_MS, result });
  if (previewCache.size > MAX_PREVIEW_CACHE_ENTRIES) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
}

async function previewAcceptedOnce(
  ctx: ReadContext,
  snapshot: Snapshot,
  source: Dependencies,
  admissions: AcceptedYouAdmissions,
  kind: ReadKind,
  markerKey?: string,
): Promise<ViewResult> {
  const fallback = () => {
    const saved = savedView(ctx, snapshot, source.fresh ? source : null, kind, markerKey);
    if (saved) return saved;
    throw unavailable();
  };
  const key = previewCacheKey(ctx, source, admissions, kind, snapshot.cached?.timeZone);
  if (!key) {
    return (await buildPreviewResult(ctx, snapshot, source, admissions, kind)) ?? fallback();
  }
  const nowMs = ctx.clock.getTime();
  const cached = readPreviewCache(key, nowMs);
  if (cached) {
    ctx.timing.cache = "preview";
    return cached;
  }
  let work = pendingPreview.get(key);
  if (work) {
    ctx.timing.cache = "joined";
  } else {
    work = runWithFreshHostedDomainRootUnwrapCache(() =>
      buildPreviewResult({ ...ctx, signal: AbortSignal.timeout(12000) }, snapshot, source, admissions, kind),
    )
      .then((result) => {
        if (result) rememberPreviewCache(key, result, ctx.clock.getTime());
        return result;
      })
      .finally(() => pendingPreview.delete(key));
    pendingPreview.set(key, work);
  }
  const built = await ctx.timing.measure("computeWait", () => waitForAbortableSettlement(work, ctx.signal));
  return built ?? fallback();
}

async function buildDemographicsPreview(
  ctx: ReadContext,
  inputs: Inputs,
  cachedViews: Cache["views"] | undefined,
  staleNote: ViewResult["stale"],
): Promise<ViewResult> {
  const base = buildViews(
    inputs.hasPendingAnswers && inputs.publishedInputs ? inputs.publishedInputs(inputs.evidence.habits) : inputs,
    cachedViews,
  );
  await ctx.timing.measure("shownWeeks", () => withShownWeeks(ctx.member.id, base, inputs.asOf, ctx.signal));
  if (!inputs.hasPendingAnswers) {
    return { views: base, timeZone: inputs.timeZone, revision: null, stale: staleNote };
  }
  const preview = buildCurrentViews(inputs, cachedViews, "lifestyle");
  return {
    views: { ...base, lifestyle: preview.lifestyle, you: { ...base.you, lifestyle: preview.you.lifestyle } },
    timeZone: inputs.timeZone,
    revision: null,
    stale: staleNote,
  };
}

/**
 * Score accepted actions before the runtime publishes them. The preview is
 * never published. Returns null when rate-limited or inputs cannot be built so
 * each caller falls back with its own `kind`/`markerKey`.
 */
async function buildPreviewResult(
  ctx: ReadContext,
  snapshot: Snapshot,
  source: Dependencies,
  admissions: AcceptedYouAdmissions,
  kind: ReadKind,
): Promise<ViewResult | null> {
  const { member, clock, signal, timing } = ctx, { cached, observed } = snapshot;
  const freshSource = source.fresh ? source : null;
  const staleNote = source.fresh
    ? null
    : { since: source.ref.generatedAt, text: "Showing your last available measurements." };
  const matching = freshSource && cached && observed && observed.dependency === dependencyKey(
    member.id, source.ref, cached.timeZone, toLocalDayKey(clock, cached.timeZone), source.proofs.revision,
  ) ? { views: cached.views, timeZone: cached.timeZone, revision: observed.revision, stale: null } : null;
  if (!(await consumeCompute(member.id, timing)).allowed) return null;
  const inputs = await readInputs(ctx, source, admissions.answers, admissions.demographics, !source.fresh).catch(error => {
    signal.throwIfAborted();
    if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    return null;
  });
  if (!inputs) return null;
  // Every accepted action is already reflected in the replica: publish when fresh, else fall back cleanly.
  if (!inputs.publishedInputs) return freshSource ? rebuild(ctx, snapshot, freshSource, inputs) : null;
  timing.cache = "preview";
  if (inputs.hasPendingDemographics) {
    return buildDemographicsPreview(ctx, inputs, cached?.views, staleNote);
  }
  // Only Lifestyle uses the pending answers. Its lines need signed years alone.
  const preview = buildCurrentViews(inputs, cached?.views, "lifestyle");
  if (kind !== "you") return { views: preview, timeZone: inputs.timeZone, revision: null, stale: staleNote };
  // Installed clients' headline, weekly summary and daily card use published evidence.
  const canonical = matching?.views ?? buildCurrentViews(inputs.publishedInputs(inputs.evidence.habits), cached?.views);
  const views = { ...canonical, you: { ...canonical.you, lifestyle: preview.you.lifestyle } };
  return { views, timeZone: inputs.timeZone, revision: null, stale: staleNote };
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

/**
 * The saved view, when it can answer: a hit, or for an owner read the last
 * view while a rebuild runs after the response. Null means build one now.
 */
function savedView(
  ctx: ReadContext, { cached, observed }: Snapshot, source: Dependencies | null | undefined,
  ownerKind?: ReadKind, markerKey?: string,
): ViewResult | null {
  const { member, clock, timing } = ctx;
  if (!cached || !observed) return null;
  const result = { views: cached.views, timeZone: cached.timeZone, revision: observed.revision };
  if (source && observed.dependency === dependencyKey(member.id, source.ref, cached.timeZone,
    toLocalDayKey(clock, cached.timeZone), source.proofs.revision)) {
    timing.cache = "hit";
    return { ...result, stale: null };
  }
  const hasDetail = ownerKind === "marker"
    ? markerKey && Object.hasOwn(cached.views.markers, markerKey)
    : ownerKind && cached.views[ownerKind];
  if (!ownerKind || !hasDetail || cached.views.you.version !== MODEL_VERSION) return null;
  timing.cache = "stale";
  if (source !== null) scheduleRefresh(ctx, ownerKind);
  // Current measurements, only the saved view is behind (a new day, a new
  // publication, a game change): no stale note, the app reads again.
  if (source) return { ...result, stale: null, refreshing: true };
  // Legacy bundles have only a local day. Use its start, or the observation time at an ambiguous midnight.
  const since = cached.generatedAt
    ?? resolveFloatingIsoTimestampInTimeZone(cached.views.you.asOf + "T00:00:00", cached.timeZone)?.timestamp
    ?? clock.toISOString();
  return { ...result, stale: { since, text: "Showing your last available measurements." } };
}

async function computed(ctx: ReadContext, ownerKind?: ReadKind, markerKey?: string): Promise<ViewResult> {
  const [snapshot, source] = await settleHealthReads([
    readObservedCache(ctx, ownerKind === "you"),
    dependencies(ctx, Boolean(ownerKind)).catch(error => {
      if (!ownerKind) throw error;
      preserveDenial(error);
      return undefined;
    }),
  ]);
  const freshSource = source === undefined ? undefined : source?.fresh ? source : null;
  if (freshSource === null && ownerKind) scheduleBrowserVaultRefresh(ctx.member.id);
  // Newer accepted quiz answers and demographics edits come before the saved view,
  // including for returning owners whose last published replica is >24h old.
  const admissions = await acceptedAdmissions(ctx, ownerKind, snapshot.cached, source);
  const hasPreviewAdmissions = admissions.answers.length > 0 || admissions.demographics.length > 0;
  const saved = hasPreviewAdmissions || (admissions.hasSettledDemographics && freshSource)
    ? null
    : savedView(ctx, snapshot, freshSource, ownerKind, markerKey);
  if (saved) return saved;
  if (hasPreviewAdmissions && ownerKind && source) {
    return previewAcceptedOnce(ctx, snapshot, source, admissions, ownerKind, markerKey);
  }
  if (!freshSource) {
    ctx.timing.cache = "miss";
    throw unavailable();
  }
  if (admissions.hasSettledDemographics && ownerKind) {
    return rebuildOnce(ctx, snapshot, freshSource).catch(error => {
      preserveDenial(error);
      ctx.signal.throwIfAborted();
      const fallback = savedView(ctx, snapshot, freshSource, ownerKind, markerKey);
      if (fallback) return fallback;
      throw error;
    });
  }
  return rebuildOnce(ctx, snapshot, freshSource);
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

/** Goals follow the member's current calendar even when the age view is missing or behind. */
async function liveWeek(ctx: ReadContext, today: string, result: ViewResult | null, requestSignal: AbortSignal) {
  const { member, clock, signal, timing } = ctx;
  const facts = result && "commitments" in result.views ? result.views.commitments : null;
  try {
    return await timing.measure("thisWeek", () => readThisWeek(member.id, today, clock, signal, facts, timing));
  } catch (error) {
    preserveDenial(error);
    requestSignal.throwIfAborted();
    if (result && !result.stale && !result.refreshing) throw error;
    return { thisWeek: [], finished: [], ideas: [], reminders: undefined };
  }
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
        if (!owner.timeZone && !result) throw unavailable();
        const today = goalDay(clock, owner.timeZone);
        const live = await liveWeek(ctx, today, result, requestSignal);
        if (!result) return { ...emptyYou(owner.profile, today), ...live };
        const { views, stale, refreshing } = result;
        const you = views.you;
        return {
          ...you,
          questions: questionsForClient(views, headers),
          profile: owner.profile,
          stale,
          ...(refreshing && { refreshing }),
          factors: you.factors.map(f => stale ? { ...f, state: "stale" as const } : f),
          ...live,
        };
      }
      const { views, stale, refreshing } = await computed(ctx, kind, key).catch(error => {
        preserveDenial(error);
        requestSignal.throwIfAborted();
        throw unavailable();
      });
      const detail = kind === "lifestyle" ? views.lifestyle : !("markers" in views) ? null
        : kind === "marker" ? key && Object.hasOwn(views.markers, key) ? views.markers[key] : null : views[kind];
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

/** The daily numbers in the member's saved view, for a commitment write or detail. Never starts a model run. */
export async function readCommitmentFacts(memberId: string, signal: AbortSignal, runDay?: string) {
  const row = await getPrisma().healthYouCache.findUnique({ where: { memberId } });
  const saved = row ? await open(row, signal) : null;
  const facts = saved?.views.commitments ?? null;
  return runDay ? withRecordedRuns(memberId, runDay, facts, signal) : facts;
}

/** Profile callers authorize the audience and the selector. The owner still needs vault authority. */
export async function readYouAgeForPin(memberId: string, requestSignal?: AbortSignal) {
  const timeout = AbortSignal.timeout(12000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  try {
    return await readDisplayableAge(memberId, signal);
  } catch (error) {
    requestSignal?.throwIfAborted();
    if (timeout.aborted) return null;
    throw error;
  }
}

export async function readDisplayableAge(memberId: string, signal: AbortSignal) {
  const current = await readCurrentViews(memberId, signal);
  const age = current?.views.you.age;
  return current && current.views.you.state === "ready" && age
    ? { value: age.value, gap: age.gap, revision: current.revision, timeZone: current.timeZone }
    : null;
}

/** The member's current published view, rebuilt if it's behind; null when it can't be shown now. */
async function readCurrentViews(memberId: string, signal: AbortSignal) {
  if (!isHealthEnabled()) return null;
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
        return !stale && revision !== null ? { views, revision, timeZone } : null;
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

/** Current daily numbers for a weekly text, rebuilding the saved view if it's behind. */
export async function readCurrentCommitmentFacts(memberId: string, today: string, signal: AbortSignal) {
  const current = await readCurrentViews(memberId, signal);
  return current ? withRecordedRuns(memberId, today, "commitments" in current.views ? current.views.commitments : null, signal) : null;
}

/** Read only the owner's existing estimate. A cache miss never starts a model run here. */
export async function cachedAgeChange(memberId: string, signal: AbortSignal) {
  if (!isHealthEnabled()) return null;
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

/** Current published eligibility for hot paths. No dependency computation or refresh. */
export async function readTimePublication(memberId: string, signal: AbortSignal) {
  const row = await getPrisma().healthYouCache.findUnique({ where: { memberId } });
  const saved = row && await open(row, signal);
  if (!row || !saved?.publication || !saved.generatedAt) return null;
  return { revision: row.revision, sourceRevision: saved.publication.dataVersion, observedAt: saved.generatedAt,
    asOf: saved.views.you.asOf, timeZone: saved.timeZone, eligible: saved.timeEligible === true, dates: saved.timeMovementDays ?? [],
    legacyDates: saved.timeLegacyMovementDays ?? (saved.timeZoneDays === undefined ? saved.timeMovementDays ?? [] : []), stepCounts: saved.timeStepCounts ?? [], zones: saved.timeZoneDays ?? [], commitments: saved.views.commitments };
}

export async function currentTimePublication(tx: Prisma.TransactionClient, memberId: string,
  publication: { revision: string; sourceRevision: string; observedAt: string }, clock: Date, lock = false) {
  const rows = await tx.$queryRaw<{ ref: unknown; revision: string }[]>`
    SELECT w.browser_vault_replica_ref AS ref, c.revision FROM hosted_workspace w JOIN health_you_cache c ON c.member_id=w.user_id
    WHERE w.user_id=${memberId} ${lock ? Prisma.sql`FOR SHARE OF w,c` : Prisma.empty}`;
  const row = rows[0];
  if (!row || row.revision !== publication.revision) return false;
  const ref = parseHostedBrowserVaultReplicaRef(row.ref, "Time publication");
  return !!ref && ref.dataVersion === publication.sourceRevision && ref.generatedAt === publication.observedAt &&
    assessBrowserVaultReplicaFreshness({ now: clock, replicaRef: ref }).freshness === "fresh";
}

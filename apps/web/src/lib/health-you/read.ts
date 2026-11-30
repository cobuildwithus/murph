import "server-only";
import { questionsForClient } from "./questions";
import { scheduleBrowserVaultRefresh } from "../browser-vault/session-handler";
import { randomUUID } from "node:crypto";
import { toLocalDayKey } from "@murphai/contracts";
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
import { withInputAuthority } from "../health-wins/input-authority";
import { isHealthYouEnabled } from "../health-wins/flag";
import { getPrisma } from "../prisma";
import { bundleSchema, type Person } from "./contract";
import { MODEL_VERSION } from "./engine";
import { mondayOf, saveShownWeeks, withShownWeeks } from "./age-history";
import { readYouInputs } from "./inputs";
import { gameProofs, habitEvidence } from "./game-habits";
import { buildViews, emptyYou } from "./views";
import { observeAgeSetup } from "./notice-state";
import { readThisWeek } from "./this-week";
import { offset } from "./engine/model";

const cacheSchema = z.object({ timeZone: z.string(), views: bundleSchema });
// 15: question hints and corrected diagnosis, eligibility and display values.
// 14: R25 replays habit answers and adds dated context questions.
// 13: daily questions keep the day's card and habit factors follow age eligibility
// (12: blood results carry the lab's flag and range; 11 was the saved age weeks).
export const YOU_SCHEMA_VERSION = 15;
type ReadKind = "you" | "age" | "week" | "sleep" | "fitness" | "lifestyle" | "blood" | "marker";
function binding(memberId: string, revision: string) {
  return { memberId, table: "health_you_cache", rowId: revision, field: "views" } as const;
}
async function open(row: HealthYouCache, signal: AbortSignal) {
  const [text] = await openHealthTexts(
    [{ ...binding(row.memberId, row.revision), value: row.viewsEncrypted }],
    signal,
  );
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
async function readObservedCache(
  memberId: string,
  clock: Date,
  signal: AbortSignal,
  checkAuthority: (tx: Prisma.TransactionClient) => Promise<void>,
  ageSetup: boolean,
) {
  const db = getPrisma();
  const observed = await db.healthYouCache.findUnique({ where: { memberId } });
  const cached = observed ? await open(observed, signal) : null;
  if (ageSetup && !await db.healthAgeNotice.findUnique({ where: { memberId }, select: { memberId: true } })) {
    await db.$transaction(async tx => {
      await checkAuthority(tx);
      await observeAgeSetup(tx, memberId, cached?.views.you.state === "ready", clock);
    });
  }
  return { observed, cached };
}

async function computed(
  member: { id: string; createdAt: Date },
  clock: Date,
  signal: AbortSignal,
  checkAuthority: (tx: Prisma.TransactionClient) => Promise<void>,
  refreshOwner = false,
  ageSetup = false,
) {
  const db = getPrisma(),
    memberId = member.id;
  const { observed, cached } = await readObservedCache(memberId, clock, signal, checkAuthority, ageSetup);
  const workspace = await readHostedBrowserVaultReplicaState({ userId: memberId });
  const ref = parseHostedBrowserVaultReplicaRef(
    workspace?.browserVaultReplicaRef ?? null,
    "Private health view",
  );
  const fresh =
    assessBrowserVaultReplicaFreshness({ now: clock.toISOString(), replicaRef: ref }).freshness === "fresh";
  if (!fresh && refreshOwner) scheduleBrowserVaultRefresh(memberId);
  if (!ref) throw unavailable();
  const proofs = await gameProofs(db, memberId, clock);
  if (
    cached &&
    observed?.dependency ===
      dependencyKey(memberId, ref, cached.timeZone, toLocalDayKey(clock, cached.timeZone), proofs.revision)
  ) {
    return {
      views: cached.views,
      revision: observed.revision,
      timeZone: cached.timeZone,
      stale: fresh ? null : { since: ref.generatedAt, text: "Showing your last available measurements." },
    };
  }
  if (!fresh) throw unavailable();
  if (
    !(
      await hostedAuthRateLimitStorage(db).consume("health-you-compute:member:" + memberId, {
        max: 12,
        window: 60,
      })
    ).allowed
  )
    throw unavailable();
  const inputs = await readYouInputs(memberId, signal, clock, member.createdAt, workspace).catch((error) => {
    signal.throwIfAborted();
    if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    throw unavailable();
  });
  if (inputs.sourceRevision !== ref.dataVersion) throw unavailable();
  inputs.evidence.habits = await habitEvidence(db, memberId, proofs.rows, inputs.timeZone, signal);
  const views = buildViews(inputs, cached?.views),
    dependency = dependencyKey(memberId, ref, inputs.timeZone, inputs.asOf, proofs.revision),
    revision = randomUUID();
  const weeks = await withShownWeeks(memberId, views, inputs.asOf, signal);
  const [viewsEncrypted, ...points] = await sealHealthTexts(
    [{ ...binding(memberId, revision), value: JSON.stringify({ timeZone: inputs.timeZone, views }) }, ...weeks],
    signal,
  );
  const won = await db.$transaction(async (tx) => {
    await checkAuthority(tx);
    const current = await readHostedBrowserVaultReplicaState({ userId: memberId, prisma: tx });
    const latest = parseHostedBrowserVaultReplicaRef(
      current?.browserVaultReplicaRef ?? null,
      "Private health view",
    );
    if (
      !latest ||
      dependencyKey(
        memberId,
        latest,
        inputs.timeZone,
        toLocalDayKey(new Date(), inputs.timeZone),
        (await gameProofs(tx, memberId, new Date())).revision,
      ) !== dependency
    )
      throw unavailable();
    return publishView(tx, observed, { memberId, dependency, revision, viewsEncrypted }, weeks, points);
  });
  if (!won) {
    const winner = await db.healthYouCache.findUnique({ where: { memberId } });
    if (!winner || winner.dependency !== dependency) throw unavailable();
    const stored = await open(winner, signal);
    if (!stored) throw unavailable();
    return { ...stored, revision: winner.revision, stale: null };
  }
  return { views, revision, timeZone: inputs.timeZone, stale: null };
}
export async function readPrivateYou(
  auth: HostedNativeMemberAuth,
  kind: ReadKind,
  requestSignal: AbortSignal,
  key?: string,
  headers?: Headers,
) {
  const db = getPrisma(),
    memberId = auth.member.id,
    clock = new Date();
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(12000)]);
  return withInputAuthority(
    () => db.$transaction((tx) => authority(auth, tx)),
    async () => {
      const saved = await db.gameProfile.findUnique({
        where: { memberId },
        select: { timeZone: true, photoKey: true, firstNameEncrypted: true },
      });
      const [name] = await openGameTexts(
        [
          {
            memberId,
            table: "game_profile",
            rowId: memberId,
            field: "first_name",
            value: saved?.firstNameEncrypted,
          },
        ],
        signal,
      );
      const profile: Person = {
        memberId,
        firstName: name ?? "You",
        avatarUrl: saved?.photoKey ? gameMediaUrl(saved.photoKey) : null,
      };
      let result: Awaited<ReturnType<typeof computed>>;
      try {
        result = await computed(auth.member, clock, signal, (tx) => authority(auth, tx), true, kind === "you");
      } catch (error) {
        if (
          isHostedOnboardingError(error) &&
          error.code !== "HEALTH_YOU_UNAVAILABLE" &&
          error.httpStatus < 500
        )
          throw error;
        requestSignal.throwIfAborted();
        if (kind === "you" && saved?.timeZone) return emptyYou(profile, toLocalDayKey(clock, saved.timeZone));
        throw unavailable();
      }
      const { views, stale } = result;
      if (kind === "you") {
        const you = views.you;
        return {
          ...you,
          questions: questionsForClient(views, headers),
          profile,
          stale,
          factors: you.factors.map((f) => (stale ? { ...f, state: "stale" as const } : f)),
          thisWeek: [...(await readThisWeek(memberId, you.asOf, clock, signal)), ...you.thisWeek],
        };
      }
      const detail =
        kind === "marker"
          ? key && Object.hasOwn(views.markers, key)
            ? views.markers[key]
            : null
          : views[kind];
      if (!detail) {
        if (kind === "marker") throw gameNotFound();
        throw hostedOnboardingError({
          code: "HEALTH_YOU_NOT_READY",
          httpStatus: 409,
          message: "There is no personal estimate for this period yet.",
        });
      }
      return { ...detail, stale };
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
        const { views, revision, timeZone, stale } = await computed(
          member,
          new Date(),
          signal,
          check,
        );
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

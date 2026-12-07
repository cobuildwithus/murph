import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import type { HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";
import { cachedAgeChange, dependencyKey, readDisplayableAge, readPrivateYou, readYouAgeForPin } from "../src/lib/health-you/read";
import { adapt } from "../src/lib/health-you/engine/feeds";
import { buildViews } from "../src/lib/health-you/views";
import { MODEL_VERSION } from "../src/lib/health-you/engine";
const mocks = vi.hoisted(() => ({
  accepted: vi.fn(),
  earn: vi.fn(),
  profileName: vi.fn(),
  after: vi.fn<(task: () => Promise<void>) => void>(),
  consume: vi.fn(),
  profile: vi.fn(),
  pointer: vi.fn(),
  observe: vi.fn(),
  proofs: vi.fn(),
  refresh: vi.fn(),
  signalRefresh: vi.fn(),
  vault: vi.fn(),
  session: vi.fn(),
  workspace: vi.fn(),
  cache: vi.fn(),
  inputs: vi.fn(),
  publish: vi.fn(),
  decrypt: vi.fn(),
  extras: vi.fn(),
  claim: vi.fn(),
  weeks: vi.fn(),
  priorWeek: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../src/lib/health-time/reconcile", () => ({ reconcileTime: mocks.earn }));
vi.mock("../src/lib/health-you/accepted-answers", async (original) => ({
  ...await original<typeof import("../src/lib/health-you/accepted-answers")>(),
  readAcceptedYouAdmissions: mocks.accepted,
}));
vi.mock("next/server", async (original) => ({ ...await original<typeof import("next/server")>(), after: mocks.after }));
vi.mock("../src/lib/health-you/game-habits", () => ({
  gameProofs: mocks.proofs,
  habitEvidence: async () => [],
}));
vi.mock("../src/lib/prisma", () => ({
  getPrisma: () => ({
    $transaction: (fn: (tx: object) => unknown) =>
      fn({ healthYouCache: { createMany: mocks.claim, updateMany: mocks.claim }, healthAgeWeek: { upsert: mocks.save } }),
    healthAgeNotice: { findUnique: async () => null },
    hostedMember: { findUniqueOrThrow: async () => ({ id: memberId, createdAt: now }) },
    $queryRaw: mocks.pointer,
    healthYouCache: { findUnique: mocks.cache },
    healthAgeWeek: { findMany: mocks.weeks, findUnique: mocks.priorWeek },
    gameProfile: { findUnique: mocks.profile },
  }),
}));
vi.mock("../src/lib/game/http/auth", () => ({ assertGameMemberAuthCurrentForRead: mocks.session }));
vi.mock("../src/lib/browser-vault/session-handler", () => ({ scheduleBrowserVaultRefresh: mocks.refresh }));
vi.mock("../src/lib/hosted-orchestration/signal-runtime", () => ({ signalHostedBrowserVaultRefreshRuntime: mocks.signalRefresh }));
vi.mock("../src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: mocks.vault }));
vi.mock("../src/lib/hosted-workspace/store", () => ({ readHostedBrowserVaultReplicaState: mocks.workspace }));
vi.mock("../src/lib/game/crypto", () => ({ openGameTexts: mocks.profileName }));
vi.mock("../src/lib/health-wins/crypto", () => ({
  openHealthTexts: mocks.decrypt,
  openHealthTextsOrNull: mocks.decrypt,
  sealHealthTexts: mocks.publish,
}));
vi.mock("../src/lib/health-you/inputs", () => ({ readYouInputs: mocks.inputs }));
vi.mock("../src/lib/health-you/notice-state", () => ({ observeAgeSetup: mocks.observe }));
vi.mock("../src/lib/health-you/this-week", () => ({ readThisWeek: mocks.extras }));
vi.mock("../src/lib/hosted-onboarding/contact-privacy", () => ({
  createHostedOpaqueIdentifier: (_key: string, v: string) => v,
}));
vi.mock("../src/lib/better-auth/rate-limit", () => ({
  hostedAuthRateLimitStorage: () => ({ consume: mocks.consume }),
}));
const now = new Date("2031-04-12T15:00:00Z"),
  asOf = "2031-04-12",
  memberId = "synthetic-owner";
const ref = {
  byteLength: 120,
  dataVersion: "d".repeat(64),
  generatedAt: now.toISOString(),
  generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
  keyId: "fixture-key",
  objectKey: "users/browser-vault-replicas/opaque/replica.json",
  replicaSchema: "murph.browser-vault-replica" as const,
  runtimeRootKeyId: "fixture-root",
  schema: "murph.hosted-browser-vault-replica-ref.v1" as const,
  sourceBundleHash: "a".repeat(64),
};
const profile = { age: 46, age_as_of: asOf, sex: "male" },
  snapshot = {
    asOf,
    evidence: { profile, labs: [{ marker: "rdw", date: asOf, value: 14, unit: "%" }] },
    timeZone: "UTC",
    historyFrom: asOf,
    sourceRevision: ref.dataVersion,
    hasWearableData: false,
    hasRecentLabReport: false,
    markers: [],
  };
const signal = new AbortController().signal;
const auth: HostedNativeMemberAuth = {
  kind: "better-auth",
  credential: "fixture-token",
  sessionId: "fixture-session",
  member: { id: memberId, billingStatus: "active", createdAt: now, updatedAt: now, suspendedAt: null },
  proof: {
    expiresAt: now,
    credentialDigest: Buffer.alloc(32),
    row: {
      id: "fixture-session",
      memberId,
      model: "session",
      lookupKey: null,
      secondaryLookupKey: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: now,
      payloadEncrypted: "fixture",
    },
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: ref, version: "1" });
  mocks.cache.mockResolvedValue(null);
  mocks.profile.mockResolvedValue({ timeZone: "UTC", firstNameEncrypted: "fixture" });
  mocks.consume.mockResolvedValue({ allowed: true });
  mocks.accepted.mockResolvedValue({ answers: [], demographics: [], hasSettledDemographics: false });
  mocks.profileName.mockResolvedValue(["Example"]);
  mocks.proofs.mockResolvedValue({ rows: [], revision: "" });
  mocks.extras.mockResolvedValue({ thisWeek: [], finished: [], ideas: [] });
  mocks.claim.mockResolvedValue({ count: 1 });
  mocks.weeks.mockResolvedValue([]);
  mocks.priorWeek.mockResolvedValue({ modelVersion: MODEL_VERSION });
});
afterEach(() => vi.useRealTimers());
describe("private view authority and dependency lifecycle", () => {
  function warm(dependency = dependencyKey(memberId, ref, "UTC", asOf)) {
    mocks.cache.mockResolvedValue({
      memberId,
      revision: "fixture",
      dependency,
      viewsEncrypted: "sealed",
    });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: buildViews(snapshot) })]);
  }
  async function finishRefresh() {
    const [task] = mocks.after.mock.lastCall!;
    await task();
    const update = mocks.claim.mock.lastCall?.[0].data;
    if (update && !Array.isArray(update)) {
      mocks.cache.mockResolvedValue({ memberId, ...update });
      mocks.decrypt.mockResolvedValue([mocks.publish.mock.lastCall![0][0].value]);
    }
  }
  it("requires a current private cache, You access and two consecutive weekly estimates for an age notification", async () => {
    warm();
    try {
      const views = buildViews(snapshot);
      function history(date: string, age: number) {
        mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: {
          ...views, age: { ...views.age, history: [{ date, age: 41.4, real: 46 }, { date: asOf, age, real: 46 }] },
        } })]);
      }
      mocks.pointer.mockResolvedValue([{ ref, dependency: dependencyKey(memberId, ref, "UTC", asOf) }]);
      history("2031-04-05", 41.2);
      expect(await cachedAgeChange(memberId, signal)).toEqual({ date: "2031-04-07", tenths: -2, timeZone: "UTC" });
      history("2031-04-05", 41.5);
      expect(await cachedAgeChange(memberId, signal)).toBeNull();
      // A saved week sits on the last day Murph computed it, so any day of the previous week compares.
      history("2031-03-31", 41.2);
      expect(await cachedAgeChange(memberId, signal)).toEqual({ date: "2031-04-07", tenths: -2, timeZone: "UTC" });
      history("2031-03-30", 42);
      expect(await cachedAgeChange(memberId, signal)).toBeNull();
      history("2031-04-05", 42);
      mocks.pointer.mockResolvedValue([]);
      expect(await cachedAgeChange(memberId, signal)).toBeNull();
      mocks.cache.mockClear();
      vi.stubEnv("MURPH_GAME_ENABLED", "false");
      expect(await cachedAgeChange(memberId, signal)).toBeNull();
      expect(mocks.cache).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("skips a weekly change across model versions and dates a same-model notice to Monday", async () => {
    const publish = (date: string, reconstructed = false) => {
      const time = new Date(date + "T12:00:00Z");
      vi.setSystemTime(time);
      const pointer = { ...ref, generatedAt: time.toISOString() };
      const dependency = dependencyKey(memberId, pointer, "UTC", date);
      mocks.cache.mockResolvedValue({ memberId, revision: "fixture", viewsEncrypted: "sealed", dependency });
      mocks.pointer.mockResolvedValue([{ ref: pointer, dependency }]);
      const views = buildViews({ ...snapshot, asOf: date });
      views.age!.history = [
        { date: "2031-04-06", age: 48.2, real: 46, ...(reconstructed && { reconstructed: true }) },
        { date, age: 47.9, real: 46 },
      ];
      mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views })]);
    };
    publish(asOf);
    mocks.priorWeek.mockResolvedValue({ modelVersion: "r24.0" });
    expect(await cachedAgeChange(memberId, signal)).toBeNull();
    expect(mocks.priorWeek).toHaveBeenCalledWith({
      where: { memberId_weekStart: { memberId, weekStart: "2031-03-31" } }, select: { modelVersion: true },
    });
    mocks.priorWeek.mockResolvedValue({ modelVersion: MODEL_VERSION });
    const notice = { date: "2031-04-07", tenths: -3, timeZone: "UTC" };
    expect(await cachedAgeChange(memberId, signal)).toEqual(notice);
    publish("2031-04-13");
    expect(await cachedAgeChange(memberId, signal)).toEqual(notice);
    mocks.priorWeek.mockResolvedValue(null);
    expect(await cachedAgeChange(memberId, signal)).toBeNull();
    publish("2031-04-13", true);
    expect(await cachedAgeChange(memberId, signal)).toEqual(notice);
  });
  it("rechecks both authorities after returning cached detail and reads live rows only on the main view", async () => {
    warm();
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
    expect(mocks.inputs).not.toHaveBeenCalled();
    expect(mocks.extras).not.toHaveBeenCalled();
    expect(mocks.profile).not.toHaveBeenCalled();
    expect(await readPrivateYou(auth, "you", signal)).toMatchObject({ state: "ready" });
    expect(mocks.observe).toHaveBeenCalledWith(expect.anything(), memberId, true, now);
    expect(mocks.vault).toHaveBeenCalledTimes(5);
    expect(mocks.session).toHaveBeenCalledTimes(5);
    expect(mocks.extras).toHaveBeenCalledOnce();
  });
  it("serves uncached You and age detail from the current replica generation", async () => {
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: ref });
    mocks.inputs.mockResolvedValue(snapshot);
    mocks.publish.mockResolvedValue(["sealed"]);
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "ready" });
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
    expect(mocks.publish).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it("hands the winning revision and its inputs to Time after publication", async () => {
    // Older publications lacked the Time projection in their dependency key.
    warm(dependencyKey(memberId, ref, "UTC", asOf).replace('"time-projection-2",', ""));
    const inputs = { ...snapshot, timeObservedAt: ref.generatedAt };
    mocks.inputs.mockResolvedValue(inputs);
    mocks.publish.mockResolvedValue(["sealed"]);
    await readPrivateYou(auth, "age", signal);
    expect(mocks.earn).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledOnce();
    await finishRefresh();
    const revision = mocks.publish.mock.lastCall![0][0].rowId;
    expect(mocks.after).toHaveBeenCalledTimes(2);
    await mocks.after.mock.lastCall![0]();
    expect(mocks.earn).toHaveBeenCalledWith(memberId, { inputs, revision, time: { eligible: true, dates: [asOf], legacyDates:[asOf], zones:[asOf] } }, expect.any(Date), expect.any(AbortSignal));
    expect(mocks.consume).toHaveBeenCalledOnce();
  });
  it("defers the missing vault refresh until after the private You response", async () => {
    const { scheduleBrowserVaultRefresh } = await vi.importActual<typeof import("../src/lib/browser-vault/session-handler")>(
      "../src/lib/browser-vault/session-handler",
    );
    mocks.refresh.mockImplementationOnce(scheduleBrowserVaultRefresh);
    warm();
    mocks.workspace.mockResolvedValueOnce({ browserVaultReplicaRef: null });
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
    expect(mocks.signalRefresh).not.toHaveBeenCalled();
    const [refresh] = mocks.after.mock.calls[0]!;
    await refresh();
    expect(mocks.signalRefresh).toHaveBeenCalledExactlyOnceWith({ userId: memberId });
  });

  it("returns the private You read while the fallback refresh is pending when after() throws", async () => {
    const { scheduleBrowserVaultRefresh } = await vi.importActual<typeof import("../src/lib/browser-vault/session-handler")>(
      "../src/lib/browser-vault/session-handler",
    );
    mocks.refresh.mockImplementationOnce(scheduleBrowserVaultRefresh);
    mocks.after.mockImplementationOnce(() => { throw new Error("Request lifecycle unavailable"); });
    let finishRefresh!: () => void;
    mocks.signalRefresh.mockReturnValueOnce(new Promise<void>(resolve => { finishRefresh = resolve; }));
    warm();
    mocks.workspace.mockResolvedValueOnce({ browserVaultReplicaRef: null });
    try {
      const read = readPrivateYou(auth, "age", signal);
      await vi.waitFor(() => expect(mocks.signalRefresh).toHaveBeenCalledExactlyOnceWith({ userId: memberId }));
      await expect(read).resolves.toMatchObject({ real: 46 });
    } finally {
      finishRefresh();
    }
  }, 5000);

  it("recovers on retry after an owner read requests a missing, expired or older publication", async () => {
    warm();
    for (const pointer of [
      null,
      { ...ref, generatedAt: "2031-04-10T07:00:00.000Z" },
      { ...ref, generation: ref.generation - 1 },
    ]) {
      mocks.workspace.mockResolvedValueOnce({ browserVaultReplicaRef: pointer });
      expect(await readPrivateYou(auth, "age", signal)).toMatchObject({ real: 46, stale: { since: asOf + "T00:00:00.000Z" } });
      expect(await readPrivateYou(auth, "you", signal)).toMatchObject({ state: "ready" });
    }
    expect(mocks.refresh.mock.calls).toEqual(Array(3).fill([memberId]));
    mocks.vault.mockRejectedValueOnce(
      hostedOnboardingError({ httpStatus: 403, code: "CONSENT_REQUIRED", message: "Consent required." }),
    );
    await expect(readPrivateYou(auth, "you", signal)).rejects.toMatchObject({ httpStatus: 403 });
    expect(mocks.refresh).toHaveBeenCalledTimes(3);
  });
  it("serves yesterday's age at local midnight without a stale note and updates the dated bundle only after the response", async () => {
    const zone = "America/Los_Angeles";
    const published = { ...ref, generatedAt: "2031-04-13T06:58:00.000Z" };
    const nextDay = "2031-04-13";
    vi.setSystemTime(new Date("2031-04-13T07:01:00.000Z"));
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: published });
    mocks.cache.mockResolvedValue({ memberId, revision: "yesterday", viewsEncrypted: "sealed",
      dependency: dependencyKey(memberId, published, zone, asOf) });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: zone, generatedAt: published.generatedAt, views: buildViews(snapshot) })]);
    mocks.inputs.mockResolvedValue({ ...snapshot, timeZone: zone, asOf: nextDay });
    mocks.publish.mockResolvedValue(["replacement"]);
    const last = await readPrivateYou(auth, "you", signal);
    // The measurements are current: no stale note or stale rows, only a read-again flag.
    expect(last).toMatchObject({ asOf, age: buildViews(snapshot).you.age, stale: null, refreshing: true });
    expect(last).not.toMatchObject({ factors: expect.arrayContaining([expect.objectContaining({ state: "stale" })]) });
    expect(mocks.inputs).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    await finishRefresh();
    expect(await readPrivateYou(auth, "you", signal)).toMatchObject({ asOf: nextDay, stale: null });
    expect(mocks.consume).toHaveBeenCalledOnce();
  });
  it("uses Monday UTC for goals when only the vault has a Pacific time zone", async () => {
    const zone = "America/Los_Angeles", sunday = "2031-04-13";
    const clock = new Date("2031-04-14T01:30:00Z");
    vi.setSystemTime(clock);
    mocks.profile.mockResolvedValue(null);
    mocks.cache.mockResolvedValue({ memberId, revision: "sunday", viewsEncrypted: "sealed",
      dependency: dependencyKey(memberId, ref, zone, sunday) });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: zone, views: buildViews(snapshot) })]);
    await readPrivateYou(auth, "you", signal);
    expect(mocks.extras.mock.lastCall?.slice(0, 3)).toEqual([memberId, "2031-04-14", clock]);
  });
  it("keeps the saved age through a compute limit or denied background authority", async () => {
    warm();
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: { ...ref, dataVersion: "b".repeat(64) } });
    mocks.consume.mockResolvedValue({ allowed: false });
    expect(await readPrivateYou(auth, "age", signal)).toMatchObject({ stale: null, refreshing: true });
    await finishRefresh();
    expect(mocks.inputs).not.toHaveBeenCalled();
    expect(await readPrivateYou(auth, "age", signal)).toMatchObject({ stale: null, refreshing: true });
    mocks.vault.mockRejectedValueOnce(hostedOnboardingError({ httpStatus: 403, code: "CONSENT_REQUIRED", message: "Denied" }));
    await finishRefresh();
    expect(mocks.consume).toHaveBeenCalledOnce();
    expect(mocks.claim).not.toHaveBeenCalled();
  });
  it("shares a cold build across siblings while checking each session and honoring request cancellation", async () => {
    let resolveInputs!: (inputs: typeof snapshot) => void;
    mocks.inputs.mockReturnValue(new Promise<typeof snapshot>(resolve => { resolveInputs = resolve; }));
    mocks.publish.mockResolvedValue(["replacement"]);
    const controller = new AbortController();
    const cancelled = readPrivateYou(auth, "age", controller.signal);
    const other = readPrivateYou(auth, "blood", signal);
    await vi.waitFor(() => expect(mocks.inputs).toHaveBeenCalledOnce());
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    resolveInputs(snapshot);
    expect(await other).toMatchObject({ stale: null });
    expect(mocks.consume).toHaveBeenCalledOnce();
    expect(mocks.claim).toHaveBeenCalledOnce();
    expect(mocks.session).toHaveBeenCalledTimes(5);
  });
  it("does not join another member's cold build", async () => {
    const second = { ...auth, member: { ...auth.member, id: "other-synthetic-owner" } };
    mocks.inputs.mockResolvedValue(snapshot);
    mocks.publish.mockResolvedValue(["sealed"]);
    await Promise.all([readPrivateYou(auth, "age", signal), readPrivateYou(second, "age", signal)]);
    expect(mocks.inputs.mock.calls.map(([id]) => id).sort()).toEqual([second.member.id, memberId].sort());
    expect(mocks.claim).toHaveBeenCalledTimes(2);
    for (const [entries] of mocks.publish.mock.calls) {
      expect(entries[0]).toMatchObject({ table: "health_you_cache", field: "views", rowId: expect.any(String) });
      expect(entries.every((entry: { memberId: string }) => entry.memberId === entries[0].memberId)).toBe(true);
    }
  });
  it("skips deferred work that another publisher has already completed", async () => {
    warm();
    mocks.workspace.mockResolvedValueOnce({ browserVaultReplicaRef: { ...ref, dataVersion: "c".repeat(64) } });
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ stale: null, refreshing: true });
    await finishRefresh();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.inputs).not.toHaveBeenCalled();
  });
  it("computes a newly available detail that the stored bundle could not display", async () => {
    warm();
    const prior = buildViews({ ...snapshot, evidence: { profile } });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: prior })]);
    const next = { ...ref, dataVersion: "b".repeat(64) };
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: next });
    mocks.inputs.mockResolvedValue({ ...snapshot, sourceRevision: next.dataVersion });
    mocks.publish.mockResolvedValue(["sealed"]);
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46, stale: null });
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.after).toHaveBeenCalledOnce();
    await mocks.after.mock.lastCall![0]();
    expect(mocks.earn).toHaveBeenCalledOnce();
  });
  it("keeps a genuine miss unavailable and releases a failed compute for a later retry", async () => {
    mocks.inputs.mockRejectedValueOnce(new Error("Unavailable"));
    await expect(readPrivateYou(auth, "age", signal)).rejects.toMatchObject({ httpStatus: 503 });
    mocks.inputs.mockResolvedValue(snapshot);
    mocks.publish.mockResolvedValue(["sealed"]);
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46, stale: null });
    expect(mocks.consume).toHaveBeenCalledTimes(2);
  });
  it("offers an answerable question from the same cache to each supported client", async () => {
    warm();
    const bundle = buildViews({
      ...snapshot,
      hasAnswerProjection: true,
      answers: new Map([["smoking", { value: "former", expired: false }]]),
      evidence: {
        ...snapshot.evidence,
        checkins: [{ date: "2031-04-10", answerKey: "smoking", smoking: "former" }],
      },
    });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: bundle })]);
    for (const [platform, build, typed] of [
      ["ios", "127", false],
      ["ios", "128", true],
      ["android", "128", false],
    ] as const) {
      const headers = new Headers({
        "X-Murph-Client-Platform": platform,
        "X-Murph-Client-Version": "1.0",
        "X-Murph-Client-Build": build,
      });
      const view = await readPrivateYou(auth, "you", signal, undefined, headers);
      expect(view).toMatchObject({ questions: [typed ? { key: "quitDate", inputKind: "date", precision: "month" } : { options: expect.arrayContaining([expect.objectContaining({ value: expect.any(String) })]) }] });
    }
    expect(await readPrivateYou(auth, "you", signal)).toMatchObject({ questions: bundle.optionQuestions });
  });
  it("rejects a computation if a verified game day changes during projection", async () => {
    warm();
    mocks.proofs
      .mockResolvedValueOnce({ rows: [], revision: "first" })
      .mockResolvedValueOnce({ rows: [], revision: "corrected" });
    mocks.inputs.mockResolvedValue(snapshot);
    mocks.publish.mockResolvedValue(["synthetic"]);
    // The foreground can still show the last estimate. The rebuild verifies its inputs again before publishing.
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "ready", stale: null, refreshing: true });
    mocks.proofs.mockReset();
    mocks.proofs.mockResolvedValueOnce({ rows: [], revision: "first" }).mockResolvedValueOnce({ rows: [], revision: "corrected" });
    await finishRefresh();
    expect(mocks.claim).not.toHaveBeenCalled();
  });
  it("lets consent withdrawal win even on a warm read", async () => {
    warm();
    mocks.vault
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        hostedOnboardingError({ httpStatus: 403, code: "CONSENT_REQUIRED", message: "Consent required." }),
      );
    await expect(readPrivateYou(auth, "you", signal)).rejects.toMatchObject({ httpStatus: 403 });
  });
  it("never turns a failed new publication read into an imputed age", async () => {
    warm();
    mocks.workspace.mockResolvedValue({
      browserVaultReplicaRef: { ...ref, dataVersion: "e".repeat(64) },
      version: "2",
    });
    mocks.inputs.mockRejectedValue(new Error("Source unavailable"));
    const view = await readPrivateYou(auth, "you", signal);
    expect(view).toMatchObject({ state: "ready", age: buildViews(snapshot).you.age, stale: null, refreshing: true });
    await finishRefresh();
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it("replaces a readable old cache format with the current publication", async () => {
    warm();
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", retired: true })]);
    mocks.inputs.mockResolvedValue(snapshot);
    mocks.publish.mockResolvedValue(["replacement"]);
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
    expect(mocks.publish).toHaveBeenCalledOnce();
  });
  it("serves a published quiz directly when there are no outstanding receipts, then the new answers once the replica advances", async () => {
    warm();
    const prior = buildViews({ ...snapshot, hasAnswerProjection: true });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: prior })]);
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({ answered: 0, total: 5, years: 0 });
    expect(mocks.inputs).not.toHaveBeenCalled();

    const next = { ...ref, dataVersion: "e".repeat(64) };
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: next });
    mocks.inputs.mockResolvedValue({
      ...snapshot, sourceRevision: next.dataVersion, hasAnswerProjection: true,
      evidence: adapt({ ...snapshot.evidence, checkins: [
        { date: asOf, reported_at: asOf, answerKey: "smoking", smoking: "current" },
        { date: asOf, reported_at: asOf, answerKey: "alcoholDrinksPerWeek", alcohol_drinks_per_week: 4.5 },
      ] }),
      answers: new Map([
        ["smoking", { value: "current", expired: false }], ["alcoholDrinksPerWeek", { value: 4.5, expired: false }],
      ]),
    });
    mocks.publish.mockResolvedValue(["replacement"]);
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({ answered: 0, stale: null, refreshing: true });
    await finishRefresh();
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({
      answered: 2, total: 5, toUpdate: 0, years: 4.9, stale: null,
      parts: [{ key: "smoking", years: 4.9,
        young: { key: "alcohol", years: -0.1 }, aging: { key: "smoking", years: 5 },
        questions: [
          { key: "smoking", answer: { value: "current", label: "100 or more and smoke now" }, expired: false },
          { key: "alcoholDrinksPerWeek", answer: { value: 4.5, label: "4.5" }, expired: false },
        ],
      }, { key: "health", years: 0 }],
    });
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.extras).not.toHaveBeenCalled();
  });
  it("serves an accepted answer over a warm publication to both owner views without saving a speculative week", async () => {
    warm();
    const choice = { id: crypto.randomUUID(), requestedAt: now.toISOString(), answer: { key: "selfRatedHealth", value: "good" } };
    mocks.accepted.mockResolvedValue({ answers: [choice], demographics: [], hasSettledDemographics: false });
    mocks.inputs.mockResolvedValue({ ...snapshot, hasAnswerProjection: true, publishedInputs: () => snapshot,
      answers: new Map([["selfRatedHealth", { value: "good", date: asOf, expired: false }]]),
    });
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({ answered: 1 });
    expect(mocks.profileName).not.toHaveBeenCalled();
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ lifestyle: { answered: 1 } });
    expect(mocks.inputs).toHaveBeenCalledWith(memberId, expect.any(AbortSignal), now, now, expect.anything(),
      expect.objectContaining({ accepted: [choice] }));
    const published = buildViews(snapshot).you;
    expect(await readPrivateYou(auth, "you", signal)).toMatchObject({
      age: published.age, questions: published.questions,
      factors: published.factors.map(({ key, list, gain, bar }) => ({ key, list, gain, bar })),
    });
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.inputs.mockClear();
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
    expect(mocks.inputs).not.toHaveBeenCalled();
  });
  it("preserves the published weekly summary and daily question on a cold Health preview", async () => {
    const published = { ...snapshot, hasAnswerProjection: true, hasHabitQuestions: true };
    const choice = { id: crypto.randomUUID(), requestedAt: now.toISOString(), answer: { key: "selfRatedHealth", value: "good" } };
    mocks.accepted.mockResolvedValue({ answers: [choice], demographics: [], hasSettledDemographics: false });
    mocks.inputs.mockResolvedValue({ ...published, publishedInputs: () => published,
      answers: new Map([["selfRatedHealth", { value: "good", date: asOf, expired: false }]]),
    });
    const canonical = buildViews(published).you;
    expect(canonical.week).toBeDefined();
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({
      week: canonical.week, questions: canonical.questions, lifestyle: { answered: 1 },
      factors: canonical.factors.map(({ key, list, gain }) => ({ key, list, gain })),
    });
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it("serves the matching publication when the preview compute budget is exhausted", async () => {
    warm();
    mocks.accepted.mockResolvedValue({
      answers: [{ id: crypto.randomUUID(), requestedAt: now.toISOString(), answer: { key: "diabetes", value: "no" } }],
      demographics: [],
      hasSettledDemographics: false,
    });
    mocks.consume.mockResolvedValue({ allowed: false });
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: buildViews(snapshot).you.state });
    expect(mocks.inputs).not.toHaveBeenCalled();
  });
  it("keeps an answer the new replica holds on screen until the saved quiz catches up", async () => {
    warm();
    const savedAt = "2031-04-12T14:00:00.000Z";
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", generatedAt: savedAt,
      views: buildViews({ ...snapshot, hasAnswerProjection: true }), publication: { dataVersion: ref.dataVersion, answerIds: [] } })]);
    const next = { ...ref, dataVersion: "b".repeat(64), memberActionsThrough: "12" };
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: next });
    const choice = { id: crypto.randomUUID(), requestedAt: savedAt, answer: { key: "selfRatedHealth", value: "good" } };
    mocks.accepted.mockResolvedValue({ answers: [choice], demographics: [], hasSettledDemographics: false });
    mocks.inputs.mockResolvedValue({ ...snapshot, sourceRevision: next.dataVersion, hasAnswerProjection: true,
      publishedAnswerIds: [choice.id], answers: new Map([["selfRatedHealth", { value: "good", date: asOf, expired: false }]]),
    });
    mocks.publish.mockResolvedValue(["replacement"]);
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({ answered: 1, stale: null });
    expect(mocks.accepted).toHaveBeenCalledWith(memberId, savedAt, now, [], next.generatedAt, "12");
    expect(mocks.publish).toHaveBeenCalledOnce();
  });
  it("keeps a saved view one publication behind when an accepted answer can't be scored", async () => {
    warm();
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: { ...ref, dataVersion: "b".repeat(64) } });
    mocks.accepted.mockResolvedValue({
      answers: [{ id: crypto.randomUUID(), requestedAt: now.toISOString(), answer: { key: "diabetes", value: "no" } }],
      demographics: [],
      hasSettledDemographics: false,
    });
    mocks.consume.mockResolvedValue({ allowed: false });
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({
      state: buildViews(snapshot).you.state, stale: null, refreshing: true,
    });
    expect(mocks.inputs).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalled();
  });
  it("immediately unlocks paused Health and Age views for an accepted demographics edit without publishing or saving a week", async () => {
    const pausedSnapshot = {
      ...snapshot,
      evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf } },
    };
    const pausedViews = buildViews(pausedSnapshot);
    expect(pausedViews.you.state).toBe("paused");
    mocks.cache.mockResolvedValue({
      memberId, revision: "paused", dependency: dependencyKey(memberId, ref, "UTC", asOf), viewsEncrypted: "sealed",
    });
    mocks.decrypt.mockResolvedValue([JSON.stringify({
      timeZone: "UTC",
      generatedAt: ref.generatedAt,
      views: pausedViews,
      publication: {
        dataVersion: ref.dataVersion,
        answerIds: [],
        demographics: { birthYear: 1985, birthYearPrecision: "exact", biologicalSex: null, status: "resolved" },
      },
    })]);
    const patch = {
      id: crypto.randomUUID(),
      requestedAt: now.toISOString(),
      applied: false,
      patch: { biologicalSex: "female" as const },
    };
    mocks.accepted.mockResolvedValue({ answers: [], demographics: [patch], hasSettledDemographics: false });
    mocks.inputs.mockResolvedValue({
      ...snapshot,
      evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf, sex: "female" } },
      hasPendingDemographics: true,
      publishedDemographics: { birthYear: 1985, birthYearPrecision: "exact", biologicalSex: null, status: "resolved" },
      publishedInputs: () => ({
        ...snapshot,
        evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf, sex: "female" } },
        hasPendingDemographics: true,
      }),
    });

    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "ready", age: { real: 46 } });
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
    // Second tab read reuses the bounded in-memory owner preview cache instead of recomputing.
    expect(mocks.inputs).toHaveBeenCalledTimes(1);
    expect(mocks.consume).toHaveBeenCalledTimes(1);
    expect(mocks.inputs).toHaveBeenCalledWith(memberId, expect.any(AbortSignal), now, now, expect.anything(),
      expect.objectContaining({ acceptedDemographics: [patch] }));
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();

    expect(mocks.earn).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
    // Shared displayable age reads use the published vault.
    mocks.accepted.mockClear();
    mocks.inputs.mockClear();
    expect(await readDisplayableAge(memberId, signal)).toBeNull();
    expect(mocks.accepted).not.toHaveBeenCalled();
  });
  it("preserves saved weekly age history read-only during a demographics preview and coalesces concurrent sibling reads", async () => {
    const savedWeekStart = "2031-03-31";
    const savedPoint = { date: "2031-04-04", age: 41.2, real: 46 };
    mocks.weeks.mockResolvedValue([{ weekStart: savedWeekStart, pointEncrypted: "sealed-week" }]);
    mocks.decrypt.mockResolvedValue([JSON.stringify(savedPoint)]);
    const patch = {
      id: crypto.randomUUID(),
      requestedAt: now.toISOString(),
      applied: false,
      patch: { biologicalSex: "female" as const },
    };
    mocks.accepted.mockResolvedValue({
      answers: [],
      demographics: [patch],
      hasSettledDemographics: false,
      maxPendingSeq: "21",
    });
    let releaseInputs!: () => void;
    const gate = new Promise<void>((resolve) => { releaseInputs = resolve; });
    mocks.inputs.mockImplementation(async () => {
      await gate;
      return {
        ...snapshot,
        evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf, sex: "female" } },
        hasPendingDemographics: true,
        publishedDemographics: { birthYear: 1985, birthYearPrecision: "exact", biologicalSex: null, status: "resolved" },
        publishedInputs: () => ({
          ...snapshot,
          evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf, sex: "female" } },
          hasPendingDemographics: true,
        }),
      };
    });

    const first = readPrivateYou(auth, "you", signal);
    const second = readPrivateYou(auth, "age", signal);
    releaseInputs();
    const [youView, ageView] = await Promise.all([first, second]);

    expect(youView).toMatchObject({ state: "ready", age: { real: 46 } });
    expect(ageView).toMatchObject({
      real: 46,
      history: expect.arrayContaining([expect.objectContaining(savedPoint)]),
    });
    expect(mocks.inputs).toHaveBeenCalledTimes(1);
    expect(mocks.consume).toHaveBeenCalledTimes(1);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("previews pending demographics even on a >24h stale replica while scheduling background refresh", async () => {
    const staleGeneratedAt = "2031-04-10T10:00:00.000Z";
    const staleRef = { ...ref, generatedAt: staleGeneratedAt, memberActionsThrough: "15" };
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: staleRef, version: "1" });
    const patch = {
      id: crypto.randomUUID(),
      requestedAt: now.toISOString(),
      applied: false,
      patch: { biologicalSex: "female" as const },
    };
    mocks.accepted.mockResolvedValue({
      answers: [],
      demographics: [patch],
      hasSettledDemographics: false,
      maxPendingSeq: "16",
    });
    mocks.inputs.mockResolvedValue({
      ...snapshot,
      evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf, sex: "female" } },
      hasPendingDemographics: true,
      publishedDemographics: { birthYear: 1985, birthYearPrecision: "exact", biologicalSex: null, status: "resolved" },
      publishedInputs: () => ({
        ...snapshot,
        evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf, sex: "female" } },
        hasPendingDemographics: true,
      }),
    });

    const result = await readPrivateYou(auth, "you", signal);
    expect(result).toMatchObject({
      state: "ready",
      age: { real: 46 },
      stale: { since: staleGeneratedAt, text: "Showing your last available measurements." },
    });
    expect(mocks.refresh).toHaveBeenCalledWith(memberId);
    expect(mocks.inputs).toHaveBeenCalledWith(memberId, expect.any(AbortSignal), now, now, expect.anything(),
      expect.objectContaining({ acceptedDemographics: [patch], allowStale: true }));
    expect(mocks.accepted).toHaveBeenCalledWith(memberId, staleGeneratedAt, now, [], staleGeneratedAt, "15");
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it("serves a warm cache hit without recomputing when published demographics already match a completed action", async () => {
    mocks.cache.mockResolvedValue({
      memberId, revision: "current", dependency: dependencyKey(memberId, ref, "UTC", asOf), viewsEncrypted: "sealed",
    });
    mocks.decrypt.mockResolvedValue([JSON.stringify({
      timeZone: "UTC",
      generatedAt: ref.generatedAt,
      views: buildViews(snapshot),
      publication: {
        dataVersion: ref.dataVersion,
        answerIds: [],
        demographics: { birthYear: 1985, birthYearPrecision: "exact", biologicalSex: "male", status: "resolved" },
      },
    })]);
    mocks.accepted.mockResolvedValue({
      answers: [],
      demographics: [{
        id: crypto.randomUUID(), requestedAt: now.toISOString(), applied: true, patch: { biologicalSex: "male" },
      }],
      hasSettledDemographics: false,
    });
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "ready" });
    expect(mocks.inputs).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
  });
  it("rebuilds a settled demographics edit from the newer replica and reconciles Time", async () => {
    const pausedSnapshot = {
      ...snapshot,
      evidence: { ...snapshot.evidence, profile: { age: 46, age_as_of: asOf } },
    };
    const savedAt = "2031-04-12T14:00:00.000Z";
    mocks.cache.mockResolvedValue({
      memberId, revision: "paused", dependency: dependencyKey(memberId, ref, "UTC", asOf), viewsEncrypted: "sealed",
    });
    mocks.decrypt.mockResolvedValue([JSON.stringify({
      timeZone: "UTC",
      generatedAt: savedAt,
      views: buildViews(pausedSnapshot),
      publication: { dataVersion: ref.dataVersion, answerIds: [] },
    })]);
    const next = { ...ref, dataVersion: "b".repeat(64) };
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: next });
    mocks.accepted.mockResolvedValue({ answers: [], demographics: [], hasSettledDemographics: true });
    const inputs = { ...snapshot, sourceRevision: next.dataVersion, timeObservedAt: next.generatedAt,
      publishedDemographics: { birthYear: 1985, birthYearPrecision: "exact", biologicalSex: "male", status: "resolved" } };
    mocks.inputs.mockResolvedValue(inputs);
    mocks.publish.mockResolvedValue(["replacement"]);
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "ready", age: { real: 46 } });
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.after).toHaveBeenCalledOnce();
    await mocks.after.mock.lastCall![0]();
    expect(mocks.earn).toHaveBeenCalledWith(memberId, expect.objectContaining({ inputs }), expect.any(Date), expect.any(AbortSignal));
  });
  it("never confirms a detail missing while the replica can't be checked", async () => {
    warm();
    mocks.workspace.mockRejectedValue(new Error("Workspace read failed"));
    await expect(readPrivateYou(auth, "marker", signal, "apoB")).rejects.toMatchObject({ httpStatus: 503 });
    await expect(readPrivateYou(auth, "age", signal)).resolves.toMatchObject({ real: 46 });
  });
  it("reads today's live rows for a view rebuilding after midnight and keeps it when they fail", async () => {
    warm();
    const later = new Date("2031-04-13T01:00:00Z");
    vi.setSystemTime(later);
    mocks.extras.mockRejectedValueOnce(new Error("Challenge read failed"));
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ asOf, stale: null, refreshing: true });
    // The goals still count from the cached view's daily facts.
    expect(mocks.extras).toHaveBeenCalledWith(memberId, "2031-04-13", later, expect.any(AbortSignal), expect.objectContaining({ asOf }), expect.anything());
  });
  it("keeps the quiz readable after the first habit answer with no measurements", async () => {
    warm();
    const baseline = { ...snapshot, evidence: { profile }, hasAnswerProjection: true, hasHabitQuestions: true };
    const prior = buildViews(baseline);
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: prior })]);
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({ answered: 0 });

    const next = { ...ref, dataVersion: "b".repeat(64) };
    const key = "coffee_cups", value = "Three";
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: next });
    mocks.inputs.mockResolvedValue({
      ...baseline, sourceRevision: next.dataVersion,
      evidence: adapt({ profile, checkins: [{ date: asOf, form: "murph-habits-v1", topic: key, answer: value }] }),
      answers: new Map([[key, { value, expired: false }]]),
    });
    mocks.publish.mockResolvedValue(["replacement"]);
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({ answered: 0, stale: null, refreshing: true });
    await finishRefresh();
    await expect(readPrivateYou(auth, "lifestyle", signal)).resolves.toMatchObject({
      answered: 1, total: prior.lifestyle!.total, toUpdate: 0,
      parts: expect.arrayContaining([expect.objectContaining({ key: "food", questions: expect.arrayContaining([
        expect.objectContaining({ key, answer: { value, label: value } }),
      ]) })]),
    });
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({
      state: "building", building: { have: 1, need: 2 },
      lifestyle: { answered: 1, total: prior.lifestyle!.total, toUpdate: 0 },
    });
  });
  it("returns the detail not-ready response when there are no eligible lifestyle questions", async () => {
    warm();
    await expect(readPrivateYou(auth, "lifestyle", signal)).rejects.toMatchObject({ httpStatus: 409, code: "HEALTH_YOU_NOT_READY" });
  });
  it("recomputes after publication and suppresses a second new question on the same local day", async () => {
    warm();
    const old = buildViews({ ...snapshot, hasAnswerProjection: true });
    expect(old.you.questions[0].key).toBe("smoking");
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: {
      ...old, you: { ...old.you, notCounted: [{ key: "smoking", icon: "smoking", label: "Smoking", action: "answer", primary: true }] },
    } }, (key, value) => key === "featured" ? undefined : value)]);
    const next = { ...ref, dataVersion: "f".repeat(64) };
    mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: next });
    mocks.inputs.mockResolvedValue({
      ...snapshot,
      sourceRevision: next.dataVersion,
      hasAnswerProjection: true,
      evidence: {
        ...snapshot.evidence,
        checkins: [
          { date: "2031-04-11", reported_at: "2031-04-11", answerKey: "smoking", smoking: "former" },
        ],
      },
    });
    mocks.publish.mockResolvedValue(["replacement"]);
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ stale: null, refreshing: true });
    await finishRefresh();
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ questions: [] });
    expect(mocks.publish).toHaveBeenCalledOnce();
  });
  it("keeps the rollout day's unanswered daily habit for typed and option-only clients", async () => {
    const input = { ...snapshot, hasHabitQuestions: true, evidence: { profile: { age: 25, sex: "male" } } };
    const previous = buildViews(input);
    const oldCard = previous.lifestyle!.parts.flatMap(p => p.questions).find(q => q.key === "tv_hours")!;
    previous.you.version = "r23.0";
    previous.you.questions = previous.optionQuestions = [oldCard];
    mocks.cache.mockResolvedValue({ memberId, revision: "old", dependency: "previous-model", viewsEncrypted: "sealed" });
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: previous })]);
    mocks.inputs.mockResolvedValue(input);
    mocks.publish.mockResolvedValue(["replacement"]);
    const typed = new Headers({
      "X-Murph-Client-Platform": "ios", "X-Murph-Client-Version": "1.1.24", "X-Murph-Client-Build": "132",
    });
    for (const headers of [typed, undefined]) {
      expect(await readPrivateYou(auth, "you", signal, undefined, headers)).toMatchObject({ questions: [{ key: "tv_hours" }] });
    }
  });
  it("keeps completed goals on You when the age publication is unavailable", async () => {
    mocks.inputs.mockRejectedValue(new Error("Source unavailable"));
    const finished = [{ id: "goal-example", idea: "glasses", title: "Red light glasses", icon: "glasses",
      endsOn: "2031-04-06", finished: { total: 9, label: "nights", weeks: 3 } }];
    mocks.extras.mockResolvedValue({ thisWeek: [], finished, ideas: [] });
    expect(await readPrivateYou(auth, "you", signal)).toMatchObject({ state: "unavailable", finished });
    expect(mocks.extras).toHaveBeenCalledWith(memberId, asOf, now, expect.any(AbortSignal), null, expect.anything());
  });
  it("rejects the previous model's cache for the same member, publication and day", async () => {
    warm();
    // The identifier mock returns its serialized inputs so only the model version differs.
    const dependency = dependencyKey(memberId, ref, "UTC", asOf);
    mocks.cache.mockResolvedValue({
      memberId,
      revision: "old",
      dependency: dependency.replace(JSON.stringify(MODEL_VERSION), '"r26.0"'),
      viewsEncrypted: "sealed",
    });
    const retired = buildViews(snapshot);
    retired.you.version = "r26.0";
    mocks.decrypt.mockResolvedValue([JSON.stringify({ timeZone: "UTC", views: retired })]);
    mocks.inputs.mockRejectedValue(new Error("Source unavailable"));
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "unavailable" });
    expect(mocks.inputs).toHaveBeenCalledOnce();
  });
});
describe("saved weekly ages", () => {
  // Saturday 2031-04-12 sits in the week of Monday 2031-04-07.
  const spring = {
    ...snapshot,
    historyFrom: "2031-03-01",
    evidence: { profile, labs: [{ marker: "rdw", date: "2031-03-01", value: 14, unit: "%" }] },
  };
  const shown: Record<string, { date: string; age: number; real: number }> = {
    "2031-03-24": { date: "2031-03-27", age: 44.6, real: 45.9 },
    "2031-03-31": { date: "2031-04-06", age: 44.2, real: 46 },
  };
  type Entry = { table: string; rowId: string; value: string };
  function cold(input: object = spring, views?: ReturnType<typeof buildViews>) {
    mocks.inputs.mockResolvedValue(input);
    mocks.publish.mockImplementation(async (entries: Entry[]) => entries.map((entry) => "sealed " + entry.table));
    mocks.decrypt.mockImplementation(async (entries: Entry[]) =>
      entries.map((entry) =>
        entry.table === "health_age_week"
          ? shown[entry.rowId] ? JSON.stringify(shown[entry.rowId]) : null
          : JSON.stringify({ timeZone: "UTC", views: views ?? buildViews(spring) }),
      ),
    );
  }
  // The store returns the newest week first.
  function rows(...weekStarts: string[]) {
    mocks.weeks.mockResolvedValue(weekStarts.map((weekStart) => ({ weekStart, pointEncrypted: "sealed " + weekStart })));
  }
  async function ageDetail() {
    return (await readPrivateYou(auth, "age", signal)) as NonNullable<ReturnType<typeof buildViews>["age"]>;
  }
  const rebuilt = buildViews(spring).age!;
  const current = { date: asOf, age: rebuilt.value, real: rebuilt.real };
  const saved = {
    where: { memberId_weekStart: { memberId, weekStart: "2031-04-07" } },
    create: { memberId, weekStart: "2031-04-07", modelVersion: MODEL_VERSION, pointEncrypted: "sealed health_age_week" },
    update: { modelVersion: MODEL_VERSION, pointEncrypted: "sealed health_age_week" },
  };

  it("serves the weeks Murph showed, recalculates only the weeks before saving began and saves this week", async () => {
    cold();
    rows("2031-03-31", "2031-03-24");
    const age = await ageDetail();
    const earlier = rebuilt.history.filter((point) => point.date < "2031-03-24");
    expect(earlier.length).toBeGreaterThan(1);
    expect(age.history).toEqual([
      ...earlier.map((point) => ({ ...point, reconstructed: true })),
      shown["2031-03-24"],
      shown["2031-03-31"],
      current,
    ]);
    expect(age.historyLabel).toBe(
      "From March 27, each week shows Murph's last estimate for that week. Earlier weeks are recalculated with the current model.",
    );
    expect(mocks.weeks).toHaveBeenCalledWith({
      where: { memberId, weekStart: { lt: "2031-04-07" } },
      orderBy: { weekStart: "desc" },
      take: 53,
      select: { weekStart: true, pointEncrypted: true },
    });
    expect(mocks.decrypt).toHaveBeenCalledWith(
      Object.keys(shown).map((rowId) => ({
        memberId, table: "health_age_week", rowId, field: "point", value: "sealed " + rowId,
      })),
      expect.anything(),
    );
    expect(mocks.publish.mock.calls[0][0][1]).toEqual({
      memberId, table: "health_age_week", rowId: "2031-04-07", field: "point", value: JSON.stringify(current),
    });
    expect(mocks.save.mock.calls).toEqual([[saved]]);
  });

  it("marks the whole recalculated line before any week is saved and starts saving with today", async () => {
    cold();
    const age = await ageDetail();
    expect(age.history).toEqual([
      ...rebuilt.history.filter((point) => point.date < "2031-04-07").map((point) => ({ ...point, reconstructed: true })),
      current,
    ]);
    expect(age.historyLabel).toBe(
      "From April 12, each week shows Murph's last estimate for that week. Earlier weeks are recalculated with the current model.",
    );
    expect(mocks.decrypt).not.toHaveBeenCalled();
    expect(mocks.save.mock.calls).toEqual([[saved]]);
  });

  it("never recalculates a skipped week once the first saved week leaves the chart's year", async () => {
    cold();
    shown["2030-04-08"] = { date: "2030-04-12", age: 47, real: 45 };
    try {
      // A year-old week in the window's first Monday opens but falls before the 364 days; an older one only dates saving.
      rows("2031-03-31", "2030-04-08", "2030-01-06");
      const age = await ageDetail();
      expect(age.history).toEqual([shown["2031-03-31"], current]);
      expect(age.historyLabel).toBe("Each week shows Murph's last estimate for that week.");
      expect(mocks.decrypt.mock.calls[0][0].map((entry: Entry) => entry.rowId)).toEqual(["2030-04-08", "2031-03-31"]);
    } finally {
      delete shown["2030-04-08"];
    }
  });

  it("omits an unreadable saved week without losing the rest of the view", async () => {
    cold();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      rows("2031-03-31", "2031-03-17");
      const age = await ageDetail();
      expect(age.history).toEqual([
        ...rebuilt.history.filter((point) => point.date < "2031-03-17").map((point) => ({ ...point, reconstructed: true })),
        shown["2031-03-31"],
        current,
      ]);
      expect(warn).toHaveBeenCalledWith("Unreadable saved age weeks omitted from the chart.", { count: 1 });
      expect(mocks.save.mock.calls).toEqual([[saved]]);
    } finally {
      warn.mockRestore();
    }
  });

  it("reads and saves no week for a member without an estimate", async () => {
    cold({ ...snapshot, evidence: { profile } });
    await expect(readPrivateYou(auth, "you", signal)).resolves.toMatchObject({ state: "building" });
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.publish.mock.calls[0][0]).toHaveLength(1);
    expect(mocks.weeks).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("saves no week when another reader publishes first, and serves the winner", async () => {
    const winner = buildViews(snapshot);
    cold(spring, winner);
    mocks.cache
      .mockResolvedValueOnce({ memberId, revision: "old", dependency: "retired-model", viewsEncrypted: "sealed" })
      .mockResolvedValueOnce({
        memberId, revision: "winner", dependency: dependencyKey(memberId, ref, "UTC", asOf), viewsEncrypted: "sealed",
      });
    mocks.decrypt.mockResolvedValueOnce(["{}"]);
    mocks.claim.mockResolvedValue({ count: 0 });
    await expect(ageDetail()).resolves.toMatchObject({ history: winner.age!.history });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("returns null when readYouAgeForPin hits its internal timeout, while preserving caller aborts", async () => {
    const internalTimeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(internalTimeout.signal);
    try {
      mocks.inputs.mockImplementationOnce(async (_memberId: string, readSignal: AbortSignal) => {
        internalTimeout.abort(new DOMException("The operation timed out.", "TimeoutError"));
        readSignal.throwIfAborted();
        return snapshot;
      });
      const caller = new AbortController();
      await expect(readYouAgeForPin(memberId, caller.signal)).resolves.toBeNull();
    } finally {
      timeoutSpy.mockRestore();
    }

    const caller = new AbortController();
    mocks.inputs.mockImplementationOnce(async (_memberId: string, readSignal: AbortSignal) => {
      caller.abort(new DOMException("Client disconnected.", "AbortError"));
      readSignal.throwIfAborted();
      return snapshot;
    });
    await expect(readYouAgeForPin(memberId, caller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});

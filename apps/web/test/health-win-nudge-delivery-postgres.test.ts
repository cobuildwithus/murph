import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import { readYouInputs } from "../src/lib/health-you/inputs";
import { readPrivateYou } from "../src/lib/health-you/read";
import { readAgeSources } from "../src/lib/health-you/sources";
import { drainAgeTexts } from "../src/lib/health-you/notice-job";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeHostedNativeSessionToken } from "../src/lib/better-auth/transport";
import { readHealthWinInputs } from "../src/lib/health-wins/inputs";
import type { SessionType } from "../src/lib/health-wins/engine";
import { healthWinTextKeys } from "../src/lib/health-wins/nudge-delivery";
import { assertHealthWinTextCurrentTx, healthWinTextEgressKey } from "../src/lib/health-wins/nudge-egress";
import { drainHealthWinTexts } from "../src/lib/health-wins/nudge-job";
import { readHealthWins } from "../src/lib/health-wins/wins";
import { provisionActiveHostedDomainRootEnvelopeForUserOnly } from "../src/lib/hosted-crypto/domain-root-store";
import { readHostedMailboxWakeByDedupeKey } from "../src/lib/hosted-mailbox/store";
import { createHostedLinqChatLookupKey, createHostedPhoneLookupKey } from "../src/lib/hosted-onboarding/contact-privacy";
import { incrementHostedLinqInboundDailyState } from "../src/lib/hosted-onboarding/linq-daily-state";
import { buildHostedMemberRoutingPrivateColumns } from "../src/lib/hosted-onboarding/member-private-codecs";
import { requireHostedMemberAuthFromBearerToken } from "../src/lib/hosted-onboarding/request-auth";
import { signalHostedMailboxAppendRuntime } from "../src/lib/hosted-orchestration/signal-runtime";
import { recordHostedLaunchRequiredConsent } from "../src/lib/legal/consent";
import { getPrisma } from "../src/lib/prisma";
import { issueHostedAppSession } from "./support/hosted-auth-session";
import { localRosterCrypto, rosterPhoneIdentity, syntheticPhone } from "./support/roster-postgres";

vi.mock("../src/lib/health-you/inputs", () => ({ readYouInputs: vi.fn() }));
vi.mock("../src/lib/browser-vault/session-handler", () => ({ scheduleBrowserVaultRefresh: vi.fn() }));
vi.mock("../src/lib/health-wins/inputs", () => ({ readHealthWinInputs: vi.fn() }));
vi.mock("../src/lib/hosted-orchestration/signal-runtime", () => ({ signalHostedMailboxAppendRuntime: vi.fn() }));

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("Win text delivery proof requires a local test database.");
}

const db = getPrisma();
const memberId = randomUUID();
const threadId = `fixture-thread-${memberId}`;
const readOptions = { signal: new AbortController().signal };

function recordedSessions(types: SessionType[]) {
  vi.mocked(readHealthWinInputs).mockImplementation(async (_memberId, checkAuthority, today) => {
    await checkAuthority();
    const sessions = types.flatMap(type => ["02", "03", "04"].map(day => ({
      type, minutes: 16, date: `${today.slice(0, 7)}-${day}`,
    })));
    return { input: { member: { today, age: null, sex: null, wearableProvider: null }, sessions },
      milestones: [], sourceRevision: types.join("-"), complete: true, distanceArtUrl: null };
  });
}

async function seedMember() {
  localRosterCrypto();
  vi.stubEnv("MURPH_HEALTH_FEED_MEMBER_IDS", memberId);
  vi.stubEnv("MURPH_HEALTH_WIN_TEXT_MEMBER_IDS", "*");
  vi.stubEnv("MURPH_HEALTH_WINS_RANKING", "false");
  vi.stubEnv("HOSTED_BETTER_AUTH_SECRET", Buffer.alloc(32, 29).toString("base64url"));
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 71).toString("base64url"));

  await db.hostedMember.create({ data: { id: memberId, billingStatus: "active",
    gameProfile: { create: { firstNameEncrypted: "synthetic", timeZone: "UTC" } } } });
  for (const domain of ["control", "ingress"] as const) {
    await provisionActiveHostedDomainRootEnvelopeForUserOnly({ domain, userId: memberId, prisma: db });
  }
  for (const scope of ["launch.legal", "launch.health-data"] as const) {
    await recordHostedLaunchRequiredConsent({ memberId, scope, prisma: db });
  }
  const phone = syntheticPhone(), line = syntheticPhone();
  await rosterPhoneIdentity(db, memberId, phone);
  const route = await buildHostedMemberRoutingPrivateColumns({ memberId, prisma: db, linqChatId: threadId,
    linqRecipientPhone: line, pendingLinqChatId: null, pendingLinqRecipientPhone: null, telegramThreadId: null, telegramUserId: null });
  await db.hostedMemberRouting.create({ data: { ...route, memberId, linqChatLookupKey: createHostedLinqChatLookupKey(threadId),
    linqParticipantContactKind: "phone", linqParticipantContactLookupKey: createHostedPhoneLookupKey(phone),
    linqRecipientPhoneLookupKey: createHostedPhoneLookupKey(line) } });
  await db.hostedLinqChatHealth.create({ data: { linqChatLookupKey: createHostedLinqChatLookupKey(threadId)!,
    providerObservedAt: new Date(), providerUpdatedAt: new Date(), providerStatus: "healthy", isGroup: false, service: "iMessage" } });
  await incrementHostedLinqInboundDailyState({ memberId, occurredAt: new Date(), prisma: db });

  const { token } = await issueHostedAppSession({ memberId });
  return requireHostedMemberAuthFromBearerToken(new Request("https://fixture.example.test", {
    headers: { authorization: `Bearer ${serializeHostedNativeSessionToken(token)}` },
  }));
}

describe.skipIf(!enabled)("health win text delivery through PostgreSQL", () => {
  afterEach(async () => {
    vi.clearAllMocks();
    vi.useRealTimers();
    await db.hostedLinqChatHealth.deleteMany({ where: { linqChatLookupKey: createHostedLinqChatLookupKey(threadId)! } });
    await db.hostedMember.deleteMany({ where: { id: memberId } });
    vi.unstubAllEnvs();
  });

  it("waits for imported sleep after a historical webhook and shows the connected medical organization", async () => {
    await seedMember();
    const start = new Date("2032-03-14T09:00:00Z");
    const connectionId = randomUUID();
    try {
      await db.deviceConnection.create({ data: {
        id: connectionId, userId: memberId, provider: "junction", providerAccountBlindIndex: randomUUID(),
        connectedAt: start, sources: { create: {
          id: randomUUID(), sourceInstanceKey: "oura", sourceProviderSlug: "oura",
          firstSeenAt: start, lastSeenAt: start, lastDataAt: start,
        } },
      } });
      const clinic = await db.clinicalRecordConnection.create({ data: {
        id: randomUUID(), memberId, providerDirectoryEntryId: "fixture-clinic", sourceSystem: "epic",
        displayName: "Copper Creek Clinic", requestedScopesJson: [], connectedAt: start,
        fhirBaseHash: "fixture-hash", fhirBaseUrlEncrypted: "fixture-envelope",
      } });
      const receipt = { connectionId, userId: memberId, provider: "junction", sourceProviderSlug: "oura", createdAt: start };
      await db.deviceSyncSignal.create({ data: { ...receipt, kind: "webhook_hint", eventType: "historical.data.sleep.created" } });
      expect(await readAgeSources(memberId, start)).toEqual([
        { kind: "wearable", displayName: "Oura", state: "arriving" },
        { kind: "medical_records", displayName: "Copper Creek Clinic", state: "arriving" },
      ]);
      await db.deviceSyncSignal.create({ data: { ...receipt, kind: "canonical_import", eventType: "canonical.data.sleep.imported" } });
      await db.clinicalRecordConnection.update({ where: { id: clinic.id }, data: { lastSyncCompletedAt: start } });
      expect((await readAgeSources(memberId, start)).map(row => row.state)).toEqual(["ready", "ready"]);
    } finally {
      await db.deviceConnection.deleteMany({ where: { id: connectionId, userId: memberId } });
    }
  });

  it("queues one age text after setup closes, deferring through a quiet night and a blocked chat", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2032-08-10T23:45:00Z"));
    const auth = await seedMember();
    vi.stubEnv("MURPH_HEALTH_YOU_MEMBER_IDS", memberId);
    // The profile name in this fixture predates private-field sealing.
    await db.gameProfile.delete({ where: { memberId } });
    const sweep = () => drainAgeTexts(new AbortController().signal);
    const publish = async (withLabs: boolean) => {
      const date = new Date().toISOString().slice(0, 10);
      const revision = (withLabs ? "f" : "a").repeat(64);
      vi.mocked(readYouInputs).mockResolvedValue({ asOf: date, timeZone: "UTC", historyFrom: date,
        sourceRevision: revision, hasRecentLabReport: withLabs, hasWearableData: false, availability: {}, markers: [],
        evidence: { profile: { age: 46, age_as_of: date, sex: "male" },
          labs: withLabs ? [{ marker: "rdw", date, value: 14, unit: "%" }] : [] } });
      const ref = { schema: "murph.hosted-browser-vault-replica-ref.v1", replicaSchema: "murph.browser-vault-replica",
        byteLength: 123, dataVersion: revision, generatedAt: new Date().toISOString(), generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
        keyId: "synthetic-key", objectKey: "users/browser-vault-replicas/opaque/replica.json",
        runtimeRootKeyId: "synthetic-root", sourceBundleHash: "c".repeat(64) };
      await db.hostedWorkspace.upsert({ where: { userId: memberId }, create: { userId: memberId, browserVaultReplicaRef: ref },
        update: { browserVaultReplicaRef: ref } });
    };
    expect(await readPrivateYou(auth, "you", readOptions.signal)).toMatchObject({ state: "unavailable", ageSources: [] });
    await publish(false);
    const view = await readPrivateYou(auth, "you", readOptions.signal);
    expect(view).toMatchObject({ state: "building", ageSources: [] });
    await publish(true);
    expect(await sweep()).toEqual({ checked: 1, queued: 0, errors: 0 });
    const state = () => db.healthAgeNotice.findUniqueOrThrow({ where: { memberId } });
    expect((await state()).nextCheckAt).toEqual(new Date("2032-08-11T09:00:00Z"));
    vi.setSystemTime(new Date("2032-08-11T09:03:00Z"));
    await publish(true);
    const where = { linqChatLookupKey: createHostedLinqChatLookupKey(threadId)! };
    await db.hostedLinqChatHealth.update({ where, data: { providerStatus: "OPTED_OUT" } });
    expect(await sweep()).toEqual({ checked: 1, queued: 0, errors: 0 });
    await db.hostedLinqChatHealth.update({ where, data: { providerStatus: "healthy" } });
    vi.setSystemTime(new Date("2032-08-11T09:09:00Z"));
    vi.mocked(signalHostedMailboxAppendRuntime).mockRejectedValueOnce(new Error("Synthetic handoff interruption"));
    const results = await Promise.all([sweep(), sweep(), sweep()]);
    expect(results.reduce((sum, result) => sum + result.queued, 0)).toBe(1);
    expect((await state()).nextCheckAt).toBeNull();
    const key = "health-age-ready:v1:" + memberId;
    const wake = await readHostedMailboxWakeByDedupeKey({ userId: memberId, dedupeKey: "assistant.notification.requested:" + key, prisma: db });
    const ready = await readPrivateYou(auth, "you", readOptions.signal);
    if (!("age" in ready) || !ready.age) throw new Error("Expected a displayable age");
    expect(wake).toMatchObject({ notification: { deliveryDedupeToken: key, deliveryIdempotencyKey: key,
      externalThreadRouteAuthority: { channel: "linq", threadId }, responsePolicy: { kind: "require_send_exact_text",
        text: `Your biological age estimate is ${ready.age.value.toFixed(1)}. You can see what went into it in Health.` } } });
    expect(await sweep()).toEqual({ checked: 0, queued: 0, errors: 0 });
    await db.healthAgeNotice.delete({ where: { memberId } });
    await readPrivateYou(auth, "you", readOptions.signal);
    expect((await state()).nextCheckAt).toBeNull(); // Already-ready legacy cache stays silent.
  });

  it("silently baselines, queues one fresh linked win, and rejects queued follow-ups after disablement, expiry or presentation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2032-07-10T11:00:00Z"));
    const auth = await seedMember();
    recordedSessions(["walk"]);
    const sweep = () => drainHealthWinTexts({ prisma: db });
    expect(await sweep()).toMatchObject({ claimed: 0 });
    const original = await readHealthWins(auth, readOptions);
    const mailbox = () => db.hostedMailboxItem.findMany({ where: { userId: memberId, kind: "assistant.notification.requested" } });
    const seen = () => db.healthWinNudge.findUniqueOrThrow({ where: { memberId }, select: { seenKeys: true } });
    expect((await seen()).seenKeys).toHaveLength(1);
    await sweep();
    expect(await mailbox()).toHaveLength(0);

    vi.setSystemTime(new Date("2032-07-11T11:03:00Z"));
    recordedSessions(["walk", "run", "sauna"]);
    const overlapping = await Promise.all([sweep(), sweep()]);
    expect(overlapping.map(run => run.claimed).sort()).toEqual([0, 1]);
    expect(overlapping.map(run => run.queued).sort()).toEqual([0, 1]);
    expect((await seen()).seenKeys).toHaveLength(3);
    const keys = healthWinTextKeys(memberId, "2032-07-11");
    const queued = await mailbox();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ dedupeKey: keys.mailbox, expiresAt: new Date("2032-07-11T13:30:00Z") });
    expect(signalHostedMailboxAppendRuntime).toHaveBeenCalledOnce();
    expect(await db.healthWinSet.findMany({ where: { memberId }, select: { revision: true } })).toEqual([{ revision: original.setRevision }]);

    const wake = await readHostedMailboxWakeByDedupeKey({ userId: memberId, dedupeKey: keys.mailbox, prisma: db });
    expect(wake).toMatchObject({ kind: "assistant.notification.requested", notification: {
      deliveryDedupeToken: keys.base, deliveryIdempotencyKey: keys.base, deliveryDispatchMode: "queue-only",
      route: { channel: "linq", delivery: { kind: "thread", target: threadId }, threadIsDirect: true },
      responsePolicy: { kind: "require_send_exact_text" },
    } });
    if (wake?.kind !== "assistant.notification.requested" || wake.notification.responsePolicy?.kind !== "require_send_exact_text") {
      throw new Error("Expected an exact-text wake");
    }
    const copy = wake.notification.responsePolicy.text;
    expect(copy).toMatch(/^[^\n\d—]{1,80}\?\nhttps:\/\/www\.withmurph\.ai\/wins\/[\w-]{43}$/u);
    const ref = copy.slice(copy.lastIndexOf("/") + 1);

    const check = (deliveryKey: string, at = new Date()) => db.$transaction(async tx => {
      const key = healthWinTextEgressKey(deliveryKey, memberId);
      if (!key) throw new Error("Expected health win egress");
      await assertHealthWinTextCurrentTx(tx, key, at);
    });
    const fallback = `${keys.base}:link:fallback`;
    await check(keys.base);
    await check(fallback);
    await expect(check(fallback, new Date("2032-07-11T13:30:00Z"))).rejects.toMatchObject({ httpStatus: 409 });
    vi.stubEnv("MURPH_HEALTH_WIN_TEXT_MEMBER_IDS", "");
    await expect(check(fallback)).rejects.toMatchObject({ httpStatus: 409 });
    vi.stubEnv("MURPH_HEALTH_WIN_TEXT_MEMBER_IDS", memberId);

    vi.setSystemTime(new Date("2032-07-11T11:04:00Z"));
    const presented = await readHealthWins(auth, readOptions);
    expect(presented.candidates.map(card => card.winRef)).toContain(ref);
    expect(original.candidates.map(card => card.winRef)).not.toContain(ref);
    await expect(check(fallback)).rejects.toMatchObject({ httpStatus: 409 });

    vi.setSystemTime(new Date("2032-07-12T10:12:00Z"));
    await sweep();
    expect(await mailbox()).toHaveLength(1);
  });
});

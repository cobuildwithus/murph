import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as registerCompanion } from "../app/api/companion/push-route/route";
import { POST as registerGame } from "../app/api/game/v1/push-route/route";
import * as applePush from "../src/lib/apple-push/send";
import { readHostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import { serializeHostedNativeSessionToken } from "../src/lib/better-auth/transport";
import { registerCompanionPushRoute, type CompanionPushRouteRegistration } from "../src/lib/companion/push-route";
import { deliverGamePush } from "../src/lib/game/push-delivery";
import { recordHostedLaunchRequiredConsent } from "../src/lib/legal/consent";
import { getPrisma } from "../src/lib/prisma";
import { issueHostedAppSession } from "./support/hosted-auth-session";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("Push registration proof requires a loopback test database.");
}
const db = getPrisma();
const members: string[] = [];
async function person() {
  const id = randomUUID();
  members.push(id);
  await db.hostedMember.create({ data: { id, billingStatus: "active" } });
  for (const scope of ["launch.legal", "launch.health-data"] as const) {
    await recordHostedLaunchRequiredConsent({ memberId: id, scope, prisma: db });
  }
  const { token, sessionId } = await issueHostedAppSession({ memberId: id });
  return { id, sessionId, request(registration: CompanionPushRouteRegistration) {
    return new Request("https://example.test/api/companion/push-route", {
      method: "POST", body: JSON.stringify(registration),
      headers: { authorization: `Bearer ${serializeHostedNativeSessionToken(token)}`, "content-type": "application/json" },
    });
  } };
}
function registration(): CompanionPushRouteRegistration {
  return { alertsAllowed: true, environment: "development", topic: "ai.withmurph.app.dev",
    installationId: randomUUID(), token: randomBytes(32).toString("hex") };
}

describe.skipIf(!enabled)("companion notification address ownership", () => {
  beforeEach(() => {
    vi.stubEnv("HOSTED_BETTER_AUTH_SECRET", Buffer.alloc(32, 21).toString("base64url"));
    vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 22).toString("base64url"));
    vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://example.test");
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
  });
  afterEach(async () => {
    await db.hostedMember.deleteMany({ where: { id: { in: members.splice(0) } } });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("removes every ambiguous legacy enrollment while retaining distinct APNs destinations", async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const migration = await readFile(new URL("../prisma/contract-migrations/20261202130000_companion_push_route_address_owner/migration.sql", import.meta.url), "utf8");
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path = pg_temp");
      await client.query(`CREATE TEMP TABLE companion_push_route (user_id text PRIMARY KEY, environment text, topic text, token text);
        CREATE INDEX companion_push_route_address_lookup_idx ON companion_push_route (environment, topic, token);
        INSERT INTO companion_push_route VALUES ('a', 'dev', 'app', 'shared'), ('b', 'dev', 'app', 'shared'),
          ('c', 'prod', 'app', 'shared'), ('d', 'dev', 'other-app', 'shared'), ('e', 'dev', 'app', 'unique');`);
      await client.query(migration);
      const kept = await client.query("SELECT user_id FROM companion_push_route ORDER BY user_id");
      expect(kept.rows.map(row => row.user_id)).toEqual(["c", "d", "e"]);
      await expect(client.query("INSERT INTO companion_push_route VALUES ('f', 'dev', 'app', 'unique')"))
        .rejects.toMatchObject({ code: "23505" });
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });

  it("stops an old member's prepared alert even if the new member keeps a different enabled phone", async () => {
    const prior = await person(), next = await person();
    const shared = registration(), other = registration();
    expect((await registerGame(prior.request(shared))).status).toBe(200);
    expect((await registerGame(next.request(other))).status).toBe(200);
    expect((await registerCompanion(next.request({ ...shared, alertsAllowed: false }))).status).toBe(200);
    expect(await db.companionPushRoute.findUnique({ where: { userId: prior.id } })).toBeNull();
    expect(await db.companionPushRoute.findUnique({ where: { userId: next.id } })).toMatchObject(other);
    vi.spyOn(applePush, "prepareApplePushProviderToken").mockResolvedValue({ value: "fixture", issuedAt: Date.now() });
    const send = vi.spyOn(applePush, "sendApplePush").mockResolvedValue("sent");
    const { environment, topic, token } = shared;
    expect(await deliverGamePush({ memberId: prior.id, sessionId: prior.sessionId, request: {
      target: { environment, topic, token }, collapseId: "fixture", data: {}, expiresAt: new Date(Date.now() + 60_000),
      message: { kind: "alert", body: "Fixture alert" },
    } }, async () => true)).toBe("superseded");
    expect(send).not.toHaveBeenCalled();
  });

  it("serializes competing game and companion registrations for one address", async () => {
    const a = await person(), b = await person(), shared = registration();
    const results = await Promise.all([registerGame(a.request(shared)), registerCompanion(b.request(shared))]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    const rows = await db.companionPushRoute.findMany({ where: { token: shared.token }, select: { userId: true } });
    expect(rows).toHaveLength(1);
    expect([a.id, b.id]).toContain(rows[0]!.userId);
  });

  it("refuses a delayed companion registration after the previous session was revoked", async () => {
    const prior = await person(), next = await person(), shared = registration();
    const admitted = await readHostedNativeMemberAuth(prior.request(shared), db);
    await db.hostedAuthRecord.delete({ where: { model_id: { model: "session", id: prior.sessionId } } });
    expect((await registerGame(next.request(shared))).status).toBe(200);
    await expect(registerCompanionPushRoute(admitted, shared)).rejects.toMatchObject({ httpStatus: 401 });
    expect(await db.companionPushRoute.findUnique({ where: { userId: next.id } })).toMatchObject(shared);
  });
});

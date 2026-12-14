import { randomUUID } from "node:crypto";
import { Client } from "pg";

function localTestClient(environment: NodeJS.ProcessEnv): Client {
  const url = new URL(environment.DATABASE_URL ?? "");
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.searchParams.has("host")
    || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || !/^\/murph_e2e_[a-z0-9_]+$/u.test(url.pathname)) {
    throw new Error("Runtime fixture requires an isolated local E2E database.");
  }
  return new Client({ connectionString: url.toString() });
}

export async function readPostgresRuntimeIdentityForTest(environment: NodeJS.ProcessEnv, userId: string): Promise<{
  generation: string; phase: string; target: string | null;
} | null> {
  const client = localTestClient(environment);
  try {
    await client.connect();
    const result = await client.query<{ generation: string; phase: string; target: string | null }>(
      `SELECT generation::text, phase, runner_container_name AS target FROM hosted_runtime_owner WHERE user_id = $1`, [userId]);
    return result.rows[0] ?? null;
  } finally { await client.end(); }
}

/** After the local stack stops, the cold fixture discards its entire slot
 * store. Do not leave an assignment to a destroyed slot in the retained DB. */
export async function detachStoppedBenchmarkSlotForTest(environment: NodeJS.ProcessEnv, userId: string): Promise<bigint> {
  const client = localTestClient(environment);
  try {
    await client.connect();
    const result = await client.query<{ generation: string }>(`
      UPDATE hosted_runtime_owner
      SET runner_container_name = NULL, allocation_id = NULL, updated_at = now()
      WHERE user_id = $1 AND phase = 'idle' AND attempt_id IS NULL
      RETURNING generation::text
    `, [userId]);
    if (!result.rows[0]) throw new Error("Cold-start setup requires a stopped, idle runtime.");
    return BigInt(result.rows[0].generation);
  } finally { await client.end(); }
}

/** Deliberate fault injection into the actual admission owner. The local-only
 * database guard prevents this test API from targeting a hosted database. */
export async function startStuckPostgresRuntimeForTest(environment: NodeJS.ProcessEnv, userId: string, startedAgoMs = 0) {
  if (!Number.isSafeInteger(startedAgoMs) || startedAgoMs < 0) throw new TypeError("Invalid synthetic runtime age.");
  const client = localTestClient(environment);
  const attemptId = `runtime-write-${randomUUID()}`;
  try {
    await client.connect();
    const result = await client.query(`INSERT INTO hosted_runtime_owner
      (user_id, generation, attempt_id, phase, processing_mode, allocation_id, started_at, updated_at)
      SELECT $1, 1, $2, 'starting', 'default', $3, $4, now()
      WHERE EXISTS (SELECT 1 FROM hosted_member WHERE id = $1)
      ON CONFLICT (user_id) DO UPDATE SET generation = hosted_runtime_owner.generation + 1,
        attempt_id = EXCLUDED.attempt_id, phase = 'starting', processing_mode = 'default',
        allocation_id = COALESCE(hosted_runtime_owner.allocation_id, EXCLUDED.allocation_id), workspace_version = NULL,
        provider_egress_token_hash = NULL, platform_ai_usage_allowed = false,
        started_at = EXCLUDED.started_at, accepted_at = NULL, completed_at = NULL, updated_at = now()
      WHERE hosted_runtime_owner.phase = 'idle'
      RETURNING attempt_id`, [userId, attemptId, `standby-claim-${randomUUID()}`, new Date(Date.now() - startedAgoMs)]);
    if (result.rowCount !== 1) throw new Error("Stuck runtime fixture requires an idle Postgres member.");
    return { attemptId, nextWakeAt: null, ok: true as const };
  } finally { await client.end(); }
}

export async function agePostgresRuntimeForTest(environment: NodeJS.ProcessEnv, userId: string, startedAgoMs: number) {
  if (!Number.isSafeInteger(startedAgoMs) || startedAgoMs <= 0) throw new TypeError("Invalid synthetic runtime age.");
  const client = localTestClient(environment);
  const startedAt = new Date(Date.now() - startedAgoMs).toISOString();
  try {
    await client.connect();
    const result = await client.query<{ attemptId: string }>(`UPDATE hosted_runtime_owner SET started_at = $2, updated_at = now()
      WHERE user_id = $1 AND phase <> 'idle' AND attempt_id IS NOT NULL
      RETURNING attempt_id AS "attemptId"`, [userId, startedAt]);
    if (!result.rows[0]) throw new Error("Synthetic runtime has no active attempt to age.");
    return { attemptId: result.rows[0].attemptId, startedAt, ok: true as const };
  } finally { await client.end(); }
}

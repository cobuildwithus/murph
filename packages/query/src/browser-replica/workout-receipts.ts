import type { CanonicalEntity } from "../canonical-entities.ts";
import { addDaysToIsoDate, eventRevisionFromLifecycle, isStrictIsoDate, type IntegrationIngestRecord } from "@murphai/contracts";
import { readIntegrationIngestsForEvents } from "@murphai/core";
import type { VaultReadModel } from "../read-model.ts";
import { buildActivitySessionCandidate } from "../wearables/candidates.ts";
import { readWearableExternalRef } from "../wearables/observation.ts";
import { strengthType } from "./activity-sessions.ts";

type ReceiptTarget = { revision: number; system: string; resourceId: string | null; version: string | null };

// Old delivery journals link event IDs. Those IDs survive revisions. For a
// revised owner, require its own version in the evidence linked to that output.
function matchesRevision(target: ReceiptTarget, roles: string[], delivery: IntegrationIngestRecord) {
  if (target.revision === 1) return true;
  if (!target.resourceId || !target.version || target.system !== delivery.provider) return false;
  const spec = providerEvidence.get(target.system);
  if (!spec) return false;
  const role = spec.kind + ":" + target.resourceId;
  const part = roles.includes(role) && delivery.parts.find(p => p.role === role);
  if (!part || part.mediaType !== "application/json") return false;
  let raw: Record<string, unknown> | null;
  try { raw = JSON.parse(part.content); } catch { return false; }
  if (!raw || String(raw.id) !== target.resourceId) return false;
  const version = spec.fields.map(key => raw[key]).find(value => typeof value === "string");
  return typeof version === "string" && Date.parse(version) === Date.parse(target.version);
}

const providerEvidence = new Map([
  ["whoop", { kind: "workout", fields: ["updated_at"] }],
  ["oura", { kind: "workout", fields: ["timestamp", "updated_at", "updatedAt"] }],
  ["strava", { kind: "activity", fields: ["updated_at", "updatedAt"] }],
]);

function receiptTarget(event: CanonicalEntity, start: string, end: string) {
  const { lifecycle } = event.attributes;
  if (event.kind !== "activity_session" || !event.date || event.date < start || event.date > end ||
    (lifecycle && typeof lifecycle === "object" && "receivedAt" in lifecycle)) return;
  const ref = readWearableExternalRef(event.attributes.externalRef);
  if (!ref?.system || ref.system === "manual") return;
  const candidate = buildActivitySessionCandidate(event, ref.system, ref);
  if (!candidate || !isStrictIsoDate(candidate.date) || !strengthType(candidate)) return;
  return { date: candidate.date, revision: eventRevisionFromLifecycle(lifecycle),
    system: ref.system, resourceId: ref.resourceId, version: ref.version };
}

export async function attachLegacyWorkoutReceipts(vault: VaultReadModel, options: { generatedAt?: string; signal?: AbortSignal }) {
  const today = (options.generatedAt ?? new Date().toISOString()).slice(0, 10);
  // UTC margins cover workout and publication days on either side of the date line.
  const start = addDaysToIsoDate(today, -185);
  const end = addDaysToIsoDate(today, 1);
  const targets = new Map<string, ReceiptTarget>();
  let firstWorkout = end;
  for (const event of vault.events) {
    const target = receiptTarget(event, start, end);
    if (!target) continue;
    if (target.date < firstWorkout) firstWorkout = target.date;
    targets.set(event.entityId, target);
  }
  if (!targets.size) return;
  const months: string[] = [];
  for (let month = addDaysToIsoDate(firstWorkout, -1).slice(0, 7) + "-01"; month <= end; month = addDaysToIsoDate(month, 32).slice(0, 7) + "-01") {
    months.push(month + "T00:00:00.000Z");
  }
  const receipts = new Map<string, string>();
  const deliveries = readIntegrationIngestsForEvents(vault.vaultRoot, new Set(targets.keys()), months, options.signal);
  for await (const delivery of deliveries) {
    for (const out of delivery.outputs.events) {
      const target = targets.get(out.id);
      if (!target || !matchesRevision(target, out.roles, delivery)) continue;
      const prior = receipts.get(out.id);
      if (!prior || Date.parse(delivery.importedAt) < Date.parse(prior)) receipts.set(out.id, delivery.importedAt);
    }
  }
  for (const event of vault.events) {
    if (targets.has(event.entityId))
      event.attributes = { ...event.attributes, receivedAt: receipts.get(event.entityId) ?? null };
  }
}

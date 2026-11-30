import "server-only";

import { toLocalDayKey } from "@murphai/contracts";
import type { HostedBrowserVaultReplicaRef } from "@murphai/hosted-execution";
import { assessBrowserVaultReplicaFreshness } from "@murphai/hosted-execution";
import { browserVaultReplicaRefsMatch } from "../browser-vault/ref";
import { lastSettledStepDay } from "../settled-step-day";
import type { CompanionHealthSeries } from "./companion-numbers";

type Metric = keyof CompanionHealthSeries["numbers"];
type Entry = {
  memberId: string; ref: HostedBrowserVaultReplicaRef; metrics: readonly Metric[];
  bytes: Buffer; expires: number; timer: NodeJS.Timeout;
};

// A successful, derived Progress input only. Callers check live access on every use.
// Retain at most 8 MiB of series bytes for one minute per Web process.
const entries = new Set<Entry>();
const ttlMs = 60_000;
function remove(entry: Entry) {
  entries.delete(entry);
  clearTimeout(entry.timer);
  entry.bytes.fill(0);
}

export function cachedProgressSeries(memberId: string, ref: HostedBrowserVaultReplicaRef, metrics: readonly Metric[]) {
  for (const entry of entries) {
    if (entry.memberId !== memberId || performance.now() >= entry.expires || !metrics.every(id => entry.metrics.includes(id))
      || !browserVaultReplicaRefsMatch(entry.ref, ref)) continue;
    const result: CompanionHealthSeries = JSON.parse(entry.bytes.toString());
    const now = new Date();
    if (result.window.through !== toLocalDayKey(now, result.timeZone)
      || result.stepsWindow.through !== lastSettledStepDay(now, result.timeZone)) continue;
    result.freshness = assessBrowserVaultReplicaFreshness({ now: now.toISOString(), replicaRef: ref }).freshness;
    for (const id of entry.metrics) if (!metrics.includes(id)) result.numbers[id] = null;
    return result;
  }
  return null;
}

export function rememberProgressSeries(memberId: string, ref: HostedBrowserVaultReplicaRef, metrics: readonly Metric[], result: CompanionHealthSeries) {
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) > 256 * 1024) return;
  for (const entry of entries) {
    if (entry.memberId === memberId && (entry.metrics.every(id => metrics.includes(id)) || !browserVaultReplicaRefsMatch(entry.ref, ref))) remove(entry);
  }
  const oldest = entries.values().next().value;
  if (entries.size >= 32 && oldest) remove(oldest);
  const entry: Entry = { memberId, ref, metrics: [...metrics], bytes: Buffer.from(serialized), expires: performance.now() + ttlMs,
    timer: setTimeout(() => remove(entry), ttlMs).unref() };
  entries.add(entry);
}

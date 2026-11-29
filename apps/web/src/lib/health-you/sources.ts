import "server-only";
import { formatDeviceSyncProviderLabel } from "@murphai/device-syncd/provider-label";
import { canonicalizeJunctionProviderSlug } from "@murphai/device-syncd/connect-config";
import {
  isDeviceSyncConnectionSetupPending,
  isDeviceSyncSourceDisconnectFenced,
} from "@murphai/device-syncd/public-account";
import { CLINICAL_RECORD_MAX_SOURCES } from "../clinical-records/client-contracts";
import { PrismaHostedConnectionSourceStore } from "../device-sync/prisma-store/sources";
import { getPrisma } from "../prisma";
import type { AgeSource } from "./contract";

const FIRST_HOUR = 60 * 60_000;
export function wearableArrival(
  now: Date,
  connectedAt: Date,
  sleepAt: Date | null,
  dataAt: Date | null,
): AgeSource["state"] {
  if (sleepAt && sleepAt >= connectedAt) return "ready";
  if (now.getTime() - connectedAt.getTime() < FIRST_HOUR) return "arriving";
  return dataAt && dataAt >= connectedAt ? "ready" : "needs_attention";
}

async function readSleepImports(memberId: string, connectionIds: string[]) {
  const receipts = await getPrisma().deviceSyncSignal.groupBy({
    by: ["connectionId", "sourceProviderSlug"],
    _max: { createdAt: true },
    where: {
      userId: memberId,
      connectionId: { in: connectionIds },
      sourceProviderSlug: { not: null },
      kind: "canonical_import",
      eventType: "canonical.data.sleep.imported",
    },
  });
  const latestSleep = new Map<string, number>();
  for (const receipt of receipts) {
    if (!receipt.connectionId || !receipt.sourceProviderSlug || !receipt._max.createdAt) continue;
    const slug = canonicalizeJunctionProviderSlug(receipt.sourceProviderSlug) ?? receipt.sourceProviderSlug;
    const key = receipt.connectionId + "/" + slug;
    latestSleep.set(key, Math.max(latestSleep.get(key) ?? 0, receipt._max.createdAt.getTime()));
  }
  return latestSleep;
}

async function wearableSources(memberId: string, now: Date): Promise<AgeSource[]> {
  const db = getPrisma();
  const connections = await db.deviceConnection.findMany({
    where: { userId: memberId, status: { not: "disconnected" } },
    orderBy: { id: "asc" },
    take: 32,
    select: {
      id: true,
      provider: true,
      status: true,
      setupPhase: true,
      connectedAt: true,
      lastSyncCompletedAt: true,
    },
  });
  const established = connections.filter((c) => !isDeviceSyncConnectionSetupPending(c));
  const connectionIds = established.map((c) => c.id);
  if (!connectionIds.length) return [];
  const [sources, latestSleep] = await Promise.all([
    new PrismaHostedConnectionSourceStore(db).listBoundedConnectionSourcesForConnections({ connectionIds }),
    readSleepImports(memberId, connectionIds),
  ]);
  const rows: AgeSource[] = [];
  for (const connection of established) {
    if (connection.provider !== "junction") {
      rows.push({
        kind: "wearable",
        displayName: formatDeviceSyncProviderLabel(connection.provider),
        state:
          connection.status === "active"
            ? wearableArrival(
                now,
                connection.connectedAt,
                connection.lastSyncCompletedAt,
                connection.lastSyncCompletedAt,
              )
            : "needs_attention",
      });
      continue;
    }
    for (const source of sources.filter((s) => s.connectionId === connection.id)) {
      if (source.status === "disconnected" || isDeviceSyncSourceDisconnectFenced(source)) continue;
      const slug = source.sourceProviderSlug;
      const apple = slug === "apple_health_kit";
      const sleepAt = latestSleep.get(connection.id + "/" + slug);
      const connectedAt = new Date(
        Math.max(Date.parse(source.firstSeenAt), connection.connectedAt.getTime()),
      );
      rows.push({
        kind: apple ? "apple_health" : "wearable",
        displayName: apple ? "Apple Health" : (source.displayName ?? formatDeviceSyncProviderLabel(slug)),
        state:
          source.status !== "connected" || connection.status !== "active"
            ? "needs_attention"
            : apple
              ? "ready"
              : wearableArrival(
                  now,
                  connectedAt,
                  sleepAt ? new Date(sleepAt) : null,
                  source.lastDataAt ? new Date(source.lastDataAt) : null,
                ),
      });
    }
  }
  return rows;
}

export async function readAgeSources(memberId: string, now: Date): Promise<AgeSource[]> {
  const [devices, records] = await Promise.all([
    wearableSources(memberId, now),
    getPrisma().clinicalRecordConnection.findMany({
      where: {
        memberId,
        disconnectedAt: null,
        status: { not: "disconnected" },
      },
      select: {
        displayName: true,
        status: true,
        connectedAt: true,
        lastSyncCompletedAt: true,
      },
      orderBy: { id: "asc" },
      take: CLINICAL_RECORD_MAX_SOURCES,
    }),
  ]);
  return [
    ...devices,
    ...records.map((record): AgeSource => {
      const landed = record.lastSyncCompletedAt && record.lastSyncCompletedAt >= record.connectedAt;
      return {
        kind: "medical_records",
        displayName: record.displayName,
        state: record.status !== "active" ? "needs_attention" : landed ? "ready" : "arriving",
      };
    }),
  ];
}
